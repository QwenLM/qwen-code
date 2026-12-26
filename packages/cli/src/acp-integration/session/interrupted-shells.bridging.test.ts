/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectInterruptedShells,
  recordInterruptedShellNotice,
} from './interrupted-shells.js';
import {
  mockChatRecordingService as recorder,
  mockConfig,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('interrupted shell bridging and ownership', () => {
  setupSessionTests();
  let temp: string;
  let dir: string;
  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'shell-bridging-'));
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

  it('anchors tool_call-bridged shell launches by outer call id', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_outer_receipt',
    });
    await seed('bg_aaaa0002', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_outer_pending',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_outer_pending',
                name: 'tool_call',
                args: {
                  name: 'run_shell_command',
                  arguments: { command: 'sleep 60', is_background: true },
                },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_outer_receipt' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_outer_receipt',
                name: 'tool_call',
                response: {
                  output:
                    'Background shell started.\nid: bg_aaaa0001\npid: 123',
                },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    const reportedIds = recorder.recordBackgroundTaskCompleted.mock.calls.map(
      ([payload]) =>
        (payload as { backgroundTask?: { taskId: string } }).backgroundTask
          ?.taskId,
    );
    expect(reportedIds.sort()).toEqual(['bg_aaaa0001', 'bg_aaaa0002']);
  });

  it('ignores tool_call-bridged non-shell receipts after rewind', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_rewound',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_rewound',
                name: 'tool_call',
                args: { name: 'read_file', arguments: { file_path: 'a.txt' } },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_rewound' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_rewound',
                name: 'tool_call',
                response: {
                  output:
                    'Background shell started.\nid: bg_aaaa0001\npid: 123',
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

  it('anchors case-variant bridged shell launches', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_variant',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_variant',
                name: 'tool_call',
                args: {
                  name: 'Run_Shell_Command',
                  arguments: { command: 'sleep 60', is_background: true },
                },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_variant' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_variant',
                name: 'tool_call',
                response: {
                  output:
                    'Background shell started.\nid: bg_aaaa0001\npid: 123',
                },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('does not anchor a rewound shell through a pending foreground call', async () => {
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
                name: 'run_shell_command',
                args: { command: 'sleep 5', is_background: false },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });

  it('does not carry a prompt id into a prompt-less turn when call id is reused', async () => {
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
        promptId: `${mockConfig.getSessionId()}########2`,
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
      {
        type: 'user',
        subtype: 'cron',
        message: { parts: [{ text: 'scheduled turn' }] },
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

  it('anchors a bridged shell that reuses an earlier non-shell call id', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_reuse',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_reuse',
                name: 'tool_call',
                args: { name: 'read_file', arguments: { file_path: 'a.txt' } },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_reuse' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_reuse',
                name: 'tool_call',
                response: { output: 'file contents' },
              },
            },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_reuse',
                name: 'tool_call',
                args: {
                  name: 'run_shell_command',
                  arguments: { command: 'sleep 60', is_background: true },
                },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'call_reuse' },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call_reuse',
                name: 'tool_call',
                response: {
                  output:
                    'Background shell started.\nid: bg_aaaa0001\npid: 123',
                },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('keeps the turn prompt id across an in-turn notification record', async () => {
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
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'user',
        subtype: 'notification',
        message: { parts: [{ text: 'background task finished' }] },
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
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('resets the prompt id on a delivered notification turn', async () => {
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
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'user',
        subtype: 'notification',
        deliveredTurn: true,
        message: { parts: [{ text: 'wakeup turn' }] },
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

  it('anchors a workflow subagent shell through its workflow call', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId: 'workflow-call_workflow-a1',
      ownerPromptId: `${mockConfig.getSessionId()}########2`,
      ownerCallId: 'call_workflow',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'run workflow' }] },
      },
      {
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_workflow',
                name: 'workflow',
                args: { script: 'return agent("sleep 60")' },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('resets the prompt id when a pre-persisted notification turn is delivered', async () => {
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
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'user',
        subtype: 'notification',
        notificationAwaitingDelivery: true,
        message: { parts: [{ text: 'background notification' }] },
      },
      {
        type: 'system',
        subtype: 'background_notification_delivery',
        systemPayload: { taskId: 'bg_aaaa0002', deliveredTurn: true },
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

  it.each(['notification', 'cron'])(
    'checks the delegating record in a %s turn without a user prompt id',
    async (subtype) => {
      const ownerPromptId =
        mockConfig.getSessionId() + '########' + subtype + '123';
      const owner = {
        ownerAgentId: 'general-purpose-call_agent',
        ownerCallId: 'call_agent',
        ownerPromptId,
        toolUseId: 'call_shell',
      };
      await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
        ...owner,
        ownerRecordUuid: 'active',
      });
      await seed('bg_aaaa0002', 'cancelled', 'daemon_shutdown', {
        ...owner,
        ownerRecordUuid: 'rewound',
      });
      await seed('bg_aaaa0003', 'cancelled', 'daemon_shutdown', owner);
      if (subtype === 'notification') {
        await seed('bg_aaaa0004', 'cancelled', 'daemon_shutdown', {
          ...owner,
          ownerRecordUuid: 'active',
          ownerPromptId: 'other-turn',
        });
      }
      recorder.readActiveTranscriptChain.mockResolvedValueOnce([
        { type: 'user', promptId: 'prior-turn' },
        { type: 'user', subtype, deliveredTurn: subtype === 'notification' },
        {
          type: 'assistant',
          uuid: 'active',
          ...(subtype === 'notification'
            ? { backgroundTurn: { turnId: ownerPromptId } }
            : {}),
          message: {
            parts: [
              { functionCall: { id: 'call_agent', name: 'agent', args: {} } },
            ],
          },
        },
      ]);
      const notices = await collectInterruptedShells(mockConfig);
      expect(notices.map((notice) => notice.taskId)).toEqual(
        subtype === 'notification'
          ? ['bg_aaaa0001', 'bg_aaaa0003']
          : ['bg_aaaa0001'],
      );
    },
  );

  it('checks the original delegation even when a later turn reuses both call ids', async () => {
    const owner = {
      ownerAgentId: 'general-purpose-agent_0',
      ownerCallId: 'agent_0',
      ownerPromptId: 'first',
      toolUseId: 'shell_0',
    };
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      ...owner,
      ownerRecordUuid: 'original',
    });
    await seed('bg_aaaa0002', 'cancelled', 'daemon_shutdown', {
      ...owner,
      ownerRecordUuid: 'removed',
    });
    const delegation = {
      functionCall: { id: 'agent_0', name: 'agent', args: {} },
    };
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      { type: 'user', promptId: 'first' },
      { type: 'assistant', uuid: 'original', message: { parts: [delegation] } },
      { type: 'user', promptId: 'next' },
      {
        type: 'assistant',
        uuid: 'later',
        message: {
          parts: [
            delegation,
            {
              functionCall: {
                id: 'shell_0',
                name: 'run_shell_command',
                args: { is_background: true },
              },
            },
          ],
        },
      },
    ]);
    const notices = await collectInterruptedShells(mockConfig);
    expect(notices.map((notice) => notice.taskId)).toEqual(['bg_aaaa0001']);
  });

  it('ignores a delegated shell from another branch with the same ids', async () => {
    const ownerAgentId = 'general-purpose-call_agent';
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId,
      ownerPromptId: `${mockConfig.getSessionId()}########2`,
      ownerCallId: 'call_agent',
      ownerRecordUuid: 'record-old-branch',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        uuid: 'record-new-branch',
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

  it('anchors a delegated shell when its delegating record is still active', async () => {
    const ownerAgentId = 'general-purpose-call_agent';
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId,
      ownerPromptId: `${mockConfig.getSessionId()}########2`,
      ownerCallId: 'call_agent',
      ownerRecordUuid: 'record-active-branch',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: `${mockConfig.getSessionId()}########2`,
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        uuid: 'record-active-branch',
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
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('anchors a delegated shell without a saved prompt id by its record UUID', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId: 'general-purpose-call_agent',
      ownerCallId: 'call_agent',
      ownerRecordUuid: 'record-active-branch',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: 'turn-2',
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        uuid: 'record-active-branch',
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
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
  });

  it('still rejects a legacy sidecar without a record UUID when prompts are missing', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call_shell',
      ownerAgentId: 'general-purpose-call_agent',
      ownerCallId: 'call_agent',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'user',
        promptId: 'turn-2',
        message: { parts: [{ text: 'delegate' }] },
      },
      {
        type: 'assistant',
        uuid: 'record-active-branch',
        message: {
          parts: [
            {
              functionCall: {
                id: 'call_agent',
                name: 'agent',
                args: {},
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShellsForTest();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
});
