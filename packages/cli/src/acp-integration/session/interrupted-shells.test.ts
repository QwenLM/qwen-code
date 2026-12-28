/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundShellRegistry,
  readEvictedShellTaskFromDisk,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import {
  collectInterruptedShells,
  recordInterruptedShellNotice,
} from './interrupted-shells.js';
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
  async function reportInterruptedShellsForTest() {
    for (const notice of await collectInterruptedShells(mockConfig)) {
      recordInterruptedShellNotice(mockConfig, notice);
      await session.sendUpdate(notice.update);
    }
  }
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
    await reportInterruptedShellsForTest();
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
    await reportInterruptedShellsForTest();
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
          qwenDiscreteMessage: true,
          backgroundTask: expect.objectContaining({ displayOnly: true }),
        }),
      }),
    );
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      prior,
      launchReceipt(id),
      { subtype: 'background_task_completed', systemPayload: payload },
    ]);
    await reportInterruptedShellsForTest();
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
    await reportInterruptedShellsForTest();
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
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('refuses a reused call id after rewind and keeps only the new launch', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_qwen_1',
    });
    await seed('bg_aaaa0002', 'cancelled', 'session_dispose', {
      toolUseId: 'call_qwen_1',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_qwen_1',
                name: 'run_shell_command',
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_qwen_1' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_qwen_1',
                name: 'run_shell_command',
                response: { output: '/work' },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      launchReceipt('bg_aaaa0002', 'call_qwen_1'),
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    expect(
      recorder.recordBackgroundTaskCompleted.mock.calls[0][0].backgroundTask
        .taskId,
    ).toBe('bg_aaaa0002');
  });
  it('uses the promoted receipt tail instead of an id embedded in the command', async () => {
    const output = [
      `Foreground command "grep -F 'line1" was moved to the background as bg_11111111, without being interrupted, so that a message from the user could reach you.`,
      `Status: running. PID: 1.' transcript.txt" promoted to background as bg_22222222.`,
      'Status: running. PID: 123.',
      'Output snapshot at promote time saved to: /tmp/out',
    ].join('\n');
    await seed('bg_11111111', 'cancelled', 'daemon_shutdown');
    await seed('bg_22222222', 'cancelled', 'session_dispose', {
      toolUseId: 'call-new',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call-new' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-new',
                name: 'run_shell_command',
                response: { output },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    expect(
      recorder.recordBackgroundTaskCompleted.mock.calls[0][0].backgroundTask
        .taskId,
    ).toBe('bg_22222222');
  });
  it('reports daemon shutdown and session close with their own reasons', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown');
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      launchReceipt('bg_aaaa0001'),
    ]);
    await reportInterruptedShellsForTest();
    expect(
      recorder.recordBackgroundTaskCompleted.mock.calls[0][0].displayText,
    ).toContain('daemon shutdown');
    recorder.recordBackgroundTaskCompleted.mockClear();
    await seed('bg_aaaa0001', 'cancelled', 'session_dispose');
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      launchReceipt('bg_aaaa0001'),
    ]);
    await reportInterruptedShellsForTest();
    expect(
      recorder.recordBackgroundTaskCompleted.mock.calls[0][0].displayText,
    ).toContain('session close');
  });
  it('restores truncated and hook-replaced receipts from resultDisplay', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call-trunc',
    });
    await seed('bg_aaaa0002', 'cancelled', 'session_dispose', {
      toolUseId: 'call-hook',
    });
    const chain = [
      {
        type: 'tool_result',
        toolCallResult: {
          callId: 'call-trunc',
          resultDisplay: 'Background shell bg_aaaa0001 started (pid 42).',
        },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-trunc',
                name: 'run_shell_command',
                response: { output: 'Tool output truncated.' },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: {
          callId: 'call-hook',
          resultDisplay: 'Promoted to background: bg_aaaa0002',
        },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-hook',
                name: 'run_shell_command',
                response: { output: 'hook replaced output' },
              },
            },
          ],
        },
      },
    ];
    recorder.readActiveTranscriptChain.mockResolvedValueOnce(chain);
    await reportInterruptedShellsForTest();
    const payloads = recorder.recordBackgroundTaskCompleted.mock.calls.map(
      (call) => call[0],
    );
    expect(
      payloads.map((payload) => payload.backgroundTask.taskId).sort(),
    ).toEqual(['bg_aaaa0001', 'bg_aaaa0002']);
    recorder.recordBackgroundTaskCompleted.mockClear();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      ...chain,
      ...payloads.map((payload) => ({
        subtype: 'background_task_completed',
        systemPayload: payload,
      })),
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('ignores non-shell tools when rechecking a rewound shell', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_qwen_1',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_qwen_1',
                name: 'ask_user_question',
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [{ functionCall: { id: 'call_qwen_1', name: 'read_file' } }],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: {
          callId: 'call_qwen_1',
          resultDisplay: 'Background shell bg_aaaa0001 started (pid 42).',
        },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_qwen_1',
                name: 'read_file',
                response: {
                  output: 'Background shell started.\nid: bg_aaaa0001\n',
                },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('requires receipt call ids to match the sidecar toolUseId', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call-old',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call-new' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-new',
                name: 'run_shell_command',
                response: {
                  output: 'Background shell started.\nid: bg_aaaa0001',
                },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('anchors a launch without receipt text through its toolUseId', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call-1',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'run_shell_command',
                args: { command: 'sleep 30', is_background: true },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    recorder.recordBackgroundTaskCompleted.mockClear();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('ignores foreground shell_result stdout shaped like a launch receipt', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_qwen_1',
    });
    for (const text of [
      'Background shell bg_aaaa0001 started (pid 42).',
      'Promoted to background: bg_aaaa0001',
    ]) {
      recorder.readActiveTranscriptChain.mockResolvedValueOnce([
        {
          type: 'assistant',
          message: {
            parts: [
              {
                functionCall: {
                  id: 'call_qwen_1',
                  name: 'run_shell_command',
                },
              },
            ],
          },
        },
        {
          type: 'tool_result',
          toolCallResult: {
            callId: 'call_qwen_1',
            resultDisplay: { type: 'shell_result', version: 1, text },
          },
          message: {
            parts: [
              {
                functionResponse: {
                  id: 'call_qwen_1',
                  name: 'run_shell_command',
                  response: { output: text },
                },
              },
            ],
          },
        },
      ]);
      await reportInterruptedShellsForTest();
    }
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('reports a delegated shell once while its agent call stays active', async () => {
    const ownerAgentId = 'general-purpose-call_agent';
    const ownerPromptId = `${mockConfig.getSessionId()}########2`;
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId,
      ownerPromptId,
      ownerCallId: 'call_agent',
    });
    const activeChain = [
      {
        type: 'user',
        promptId: ownerPromptId,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_agent',
                name: 'tool_call',
                args: { name: 'agent', arguments: {} },
              },
            },
          ],
        },
      },
    ];
    recorder.readActiveTranscriptChain.mockResolvedValueOnce(activeChain);
    await reportInterruptedShellsForTest();
    const payload = recorder.recordBackgroundTaskCompleted.mock.calls[0]?.[0];
    expect(payload?.backgroundTask).toMatchObject({
      taskId: 'bg_aaaa0001',
      status: 'cancelled',
      displayOnly: true,
    });
    recorder.recordBackgroundTaskCompleted.mockClear();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      ...activeChain,
      { subtype: 'background_task_completed', systemPayload: payload },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('ignores a delegated shell when a new turn reuses the root call id', async () => {
    const ownerAgentId = 'general-purpose-call_agent';
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId,
      ownerPromptId: `${mockConfig.getSessionId()}########2`,
      ownerCallId: 'call_agent',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: `${mockConfig.getSessionId()}########3`,
        message: { parts: [{ text: 'delegate again' }] },
      },
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_agent',
                name: 'tool_call',
                args: { name: 'agent', arguments: {} },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
  it('preserves >512-char toolUseId for recovery and forbids matching truncated >64 KiB ids', async () => {
    const reg = new BackgroundShellRegistry();
    const longId = 't'.repeat(513);
    reg.register({
      shellId: 'bg_aaaa0513',
      command: 'sleep 30',
      cwd: '/repo',
      status: 'running',
      startTime: 100,
      outputPath: join(dir, 'shell-bg_aaaa0513.output'),
      abortController: new AbortController(),
      toolUseId: longId,
    });
    reg.abortAll('daemon_shutdown');

    // Original receipt matches the full 513-char ID.
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'tool_result',
        toolCallResult: { callId: longId },
        message: {
          parts: [
            {
              functionResponse: {
                id: longId,
                name: 'run_shell_command',
                response: {
                  output: 'Background shell started.\nid: bg_aaaa0513',
                },
              },
            },
          ],
        },
      },
    ]);
    await expect(collectInterruptedShells(mockConfig)).resolves.toHaveLength(1);

    // After rewind, an active call with a different (even 512-char truncated)
    // call ID must not anchor the old task.
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: `${'t'.repeat(512)}... [truncated]`,
                name: 'run_shell_command',
                args: { command: 'sleep 10', is_background: true },
              },
            },
          ],
        },
      },
    ]);
    await expect(collectInterruptedShells(mockConfig)).resolves.toEqual([]);

    // When a >64 KiB ID forces truncation, recovery must not match an active
    // call whose ID equals the persisted truncated string.
    const hugeReg = new BackgroundShellRegistry();
    hugeReg.register({
      shellId: 'bg_bbbb6400',
      command: 'sleep 30',
      cwd: '/repo',
      status: 'running',
      startTime: 100,
      outputPath: join(dir, 'shell-bg_bbbb6400.output'),
      abortController: new AbortController(),
      toolUseId: 'h'.repeat(70 * 1024),
    });
    hugeReg.abortAll('daemon_shutdown');
    const persisted = readEvictedShellTaskFromDisk(dir, 'bg_bbbb6400');
    expect(persisted?.truncatedIds).toEqual(['toolUseId']);
    expect(persisted?.toolUseId).toBeDefined();

    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: persisted!.toolUseId,
                name: 'run_shell_command',
                args: { command: 'sleep 10', is_background: true },
              },
            },
          ],
        },
      },
    ]);
    await expect(collectInterruptedShells(mockConfig)).resolves.toEqual([]);

    // Even a launch receipt whose callId collides with the truncated toolUseId
    // must not anchor when `toolUseId` is marked truncated.
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'tool_result',
        toolCallResult: { callId: persisted!.toolUseId },
        message: {
          parts: [
            {
              functionResponse: {
                id: persisted!.toolUseId,
                name: 'run_shell_command',
                response: {
                  output: 'Background shell started.\nid: bg_bbbb6400',
                },
              },
            },
          ],
        },
      },
    ]);
    await expect(collectInterruptedShells(mockConfig)).resolves.toEqual([]);
  });

  it('recovers a subagent shell without emitting a truncated toolUseId and refuses truncated owner IDs', async () => {
    const ownerCallId = `call_${'a'.repeat(55)}`;
    const ownerPromptId = `${mockConfig.getSessionId()}########4`;
    const reg = new BackgroundShellRegistry();
    reg.register({
      shellId: 'bg_cccc0001',
      command: 'sleep 30',
      cwd: '/repo',
      status: 'running',
      startTime: 100,
      outputPath: join(dir, 'shell-bg_cccc0001.output'),
      abortController: new AbortController(),
      toolUseId: 't'.repeat(70 * 1024),
      ownerAgentId: 'general-purpose-call_sub',
      ownerPromptId,
      ownerCallId,
      ownerRecordUuid: 'uuid-sub-1',
    });
    reg.abortAll('daemon_shutdown');

    const persisted = readEvictedShellTaskFromDisk(dir, 'bg_cccc0001');
    expect(persisted?.truncatedIds).toEqual(['toolUseId']);
    expect(persisted?.ownerCallId).toBe(ownerCallId);

    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: ownerPromptId,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        uuid: 'uuid-sub-1',
        message: {
          parts: [
            {
              functionCall: {
                id: ownerCallId,
                name: 'agent',
                args: {},
              },
            },
          ],
        },
      },
    ]);
    const notices = await collectInterruptedShells(mockConfig);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.taskId).toBe('bg_cccc0001');
    expect(notices[0]?.backgroundTask.toolUseId).toBeUndefined();

    // When ownerCallId itself is truncated, matching on the truncated text is
    // forbidden.
    const hugeOwnerReg = new BackgroundShellRegistry();
    hugeOwnerReg.register({
      shellId: 'bg_dddd0001',
      command: 'sleep 30',
      cwd: '/repo',
      status: 'running',
      startTime: 100,
      outputPath: join(dir, 'shell-bg_dddd0001.output'),
      abortController: new AbortController(),
      toolUseId: 'call-small',
      ownerAgentId: 'general-purpose-call_huge',
      ownerPromptId,
      ownerCallId: 'o'.repeat(70 * 1024),
      ownerRecordUuid: 'uuid-sub-2',
    });
    hugeOwnerReg.abortAll('daemon_shutdown');
    const persistedHugeOwner = readEvictedShellTaskFromDisk(dir, 'bg_dddd0001');
    expect(persistedHugeOwner?.truncatedIds).toEqual(['ownerCallId']);

    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: ownerPromptId,
        message: { parts: [{ text: 'delegate huge' }] },
      },
      {
        type: 'assistant',
        uuid: 'uuid-sub-2',
        message: {
          parts: [
            {
              functionCall: {
                id: persistedHugeOwner!.ownerCallId,
                name: 'agent',
                args: {},
              },
            },
          ],
        },
      },
    ]);
    await expect(collectInterruptedShells(mockConfig)).resolves.toEqual([]);
  });
});
