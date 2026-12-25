/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  mockConnectionState,
  mockHistoryReplay,
} from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  lastSessionMock,
  spawnAgent,
} from './__tests__/acp-restore-fixture.js';
import { collectInterruptedShells } from './session/interrupted-shells.js';
import {
  appendRecoveredShellsToReplay,
  restoreBackgroundAgentsOnResume,
} from './acp-agent-load-replay.js';

describe('cold load replay with recovered shells', () => {
  it('carries a recovered shell interruption in the first bulk replay', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const temp = await mkdtemp(join(tmpdir(), 'shell-replay-load-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ]),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    const { agent, agentPromise } = await spawnAgent();
    try {
      const response = (await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      })) as { _meta?: Record<string, { updates: unknown[] }> };
      expect(
        response._meta?.['qwen.session.loadReplay']?.updates,
      ).toContainEqual(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: expect.stringContaining('daemon shutdown'),
          },
          _meta: expect.objectContaining({
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            backgroundTask: expect.objectContaining({
              taskId: 'bg_aaaa0001',
              displayOnly: true,
            }),
          }),
        }),
      );
      expect(recordBackgroundTaskCompleted).toHaveBeenCalledOnce();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps a full replay loadable and delivers the notice live', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const temp = await mkdtemp(join(tmpdir(), 'shell-replay-full-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ]),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let i = 0; i < 10000; i++) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `c${i}` },
          });
        }
      },
    );
    const { agent, agentPromise } = await spawnAgent();
    try {
      const response = (await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      })) as { _meta?: Record<string, { updates: unknown[] }> };
      expect(response._meta?.['qwen.session.loadReplay']?.updates).toHaveLength(
        10000,
      );
      expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledTimes(1);
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: expect.stringContaining('daemon shutdown'),
          },
          _meta: expect.objectContaining({
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            backgroundTask: expect.objectContaining({
              taskId: 'bg_aaaa0001',
              displayOnly: true,
            }),
          }),
        }),
      );
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
      await expect(
        collectInterruptedShells(
          innerConfig as unknown as Parameters<
            typeof collectInterruptedShells
          >[0],
        ),
      ).resolves.toEqual([]);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps an overflow notice retryable until live delivery succeeds', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shell-replay-retry-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const recordBackgroundTaskCompleted = vi.fn();
    const innerConfig = {
      getSessionId: () => 'persisted-1',
      getSessionExecutionEngine: () => 'standalone',
      storage: {
        getProjectTempDir: () => temp,
        getProjectDir: () => temp,
      },
      getChatRecordingService: () => ({
        recordBackgroundTaskCompleted,
        readActiveTranscriptChain: async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
      loadPausedBackgroundAgents: async () => [],
      consumePendingRecoveredAgentsNotice: () => undefined,
    } as unknown as Parameters<typeof appendRecoveredShellsToReplay>[0];
    const sessionArg = (
      sendUpdate: () => Promise<void>,
    ): Parameters<typeof restoreBackgroundAgentsOnResume>[1] =>
      ({ sendUpdate }) as unknown as Parameters<
        typeof restoreBackgroundAgentsOnResume
      >[1];
    const collect = () =>
      collectInterruptedShells(
        innerConfig as Parameters<typeof collectInterruptedShells>[0],
      );
    try {
      const staged = await appendRecoveredShellsToReplay(
        innerConfig,
        'persisted-1',
        undefined,
        1,
      );
      expect(staged.liveNotices).toHaveLength(1);
      expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();

      await restoreBackgroundAgentsOnResume(
        innerConfig,
        sessionArg(async () => {
          throw new Error('channel closed');
        }),
        { liveNotices: staged.liveNotices },
      );
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(collect()).resolves.toHaveLength(1);

      const sendUpdate = vi.fn(async () => {});
      await restoreBackgroundAgentsOnResume(
        innerConfig,
        sessionArg(sendUpdate),
        { liveNotices: staged.liveNotices },
      );
      expect(sendUpdate).toHaveBeenCalledOnce();
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
      await expect(collect()).resolves.toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps a full resume from overflowing the next cold load', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const temp = await mkdtemp(join(tmpdir(), 'shell-resume-full-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ]),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    mockHistoryReplay.mockImplementationOnce(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let i = 0; i < 10000; i++) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `c${i}` },
          });
        }
      },
    );
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.resumeSession({ cwd: '/tmp', sessionId: 'persisted-1' });
      expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledTimes(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
      await expect(
        collectInterruptedShells(
          innerConfig as unknown as Parameters<
            typeof collectInterruptedShells
          >[0],
        ),
      ).resolves.toEqual([]);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('records a resumed shell interruption when the replay page has room', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const temp = await mkdtemp(join(tmpdir(), 'shell-resume-room-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ]),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    mockHistoryReplay.mockImplementationOnce(async () => {});
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.resumeSession({ cwd: '/tmp', sessionId: 'persisted-1' });
      expect(recordBackgroundTaskCompleted).toHaveBeenCalledOnce();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledTimes(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('records a resumed notice through a recent replay page when the full chain overflows', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const temp = await mkdtemp(join(tmpdir(), 'shell-resume-recent-'));
    const dir = join(temp, 'background-shells', 'persisted-1');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'shell-bg_aaaa0001.status'),
      JSON.stringify({
        id: 'bg_aaaa0001',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 30',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        toolUseId: 'call-launch',
      }),
    );
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => [
          {
            type: 'tool_result',
            toolCallResult: { callId: 'call-launch' },
            message: {
              parts: [
                {
                  functionResponse: {
                    id: 'call-launch',
                    name: 'run_shell_command',
                    response: {
                      output: 'Background shell started.\nid: bg_aaaa0001',
                    },
                  },
                },
              ],
            },
          },
        ]),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    mockHistoryReplay
      .mockImplementationOnce(
        async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
          for (let i = 0; i < 10001; i++) {
            await context.sendUpdate({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `c${i}` },
            });
          }
        },
      )
      .mockImplementationOnce(async () => {});
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.resumeSession({ cwd: '/tmp', sessionId: 'persisted-1' });
      expect(recordBackgroundTaskCompleted).toHaveBeenCalledOnce();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledTimes(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });
});
