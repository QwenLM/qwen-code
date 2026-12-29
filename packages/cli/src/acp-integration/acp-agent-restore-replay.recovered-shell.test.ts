/**
 * @license
 * Copyright 2026 Qwen Team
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
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { collectInterruptedShells } from './session/interrupted-shells.js';
import { flushInterruptedShellReported } from './session/recovered-shell-reports.js';
import {
  appendRecoveredShellsToReplay,
  restoreBackgroundAgentsOnResume,
} from './acp-agent-load-replay.js';
const launchTranscript = () => [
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
];
async function writeInterruptedSidecar(temp: string): Promise<string> {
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
  return dir;
}
describe('cold load replay with recovered shells', () => {
  async function setupInterruptedShell(recordCount = 1, inherited = 0) {
    const messages = Array.from({ length: recordCount }, (_, i) => ({
      type: 'user',
      uuid: String(i),
      ...(i < inherited ? { forkedFrom: 'parent' } : {}),
      role: 'user',
      parts: [{ text: 'hi' }],
    }));
    const temp = await mkdtemp(join(tmpdir(), 'shell-replay-load-'));
    const dir = await writeInterruptedSidecar(temp);
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const recordBackgroundTaskCompleted = vi.fn();
    const originalRecorder = innerConfig.getChatRecordingService();
    Object.assign(innerConfig, {
      getChatRecordingService: vi.fn().mockReturnValue({
        ...originalRecorder,
        readActiveTranscriptChain: vi.fn(async () => launchTranscript()),
        recordBackgroundTaskCompleted,
      }),
    });
    Object.assign(innerConfig.storage, {
      getProjectTempDir: () => temp,
      getProjectDir: () => temp,
    });
    return { temp, dir, innerConfig, recordBackgroundTaskCompleted };
  }
  it('carries a recovered shell interruption in the first bulk replay', async () => {
    const { temp, recordBackgroundTaskCompleted } =
      await setupInterruptedShell();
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
    const { temp, dir, innerConfig, recordBackgroundTaskCompleted } =
      await setupInterruptedShell();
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
  function replayOneUpdatePerRecord() {
    mockHistoryReplay.mockImplementation(
      async (
        context: { sendUpdate: (update: unknown) => Promise<void> },
        records: unknown[],
      ) => {
        for (let i = 0; i < records.length; i++) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'chunk' },
          });
        }
      },
    );
  }
  it.each([
    { count: 9999, inherited: 0, hide: false, persist: true },
    { count: 10000, inherited: 0, hide: false, persist: false },
    { count: 10001, inherited: 0, hide: false, persist: true },
    { count: 10000, inherited: 9800, hide: true, persist: false },
    { count: 10004, inherited: 5, hide: true, persist: true },
    { count: 10005, inherited: 5, hide: true, persist: false },
    { count: 10005, inherited: 5, hide: false, persist: false },
    { count: 10006, inherited: 5, hide: true, persist: true },
  ])(
    'checks all $count updates before recording a notice ($inherited inherited, hide=$hide)',
    async ({ count, inherited, hide, persist }) => {
      const { temp, dir, recordBackgroundTaskCompleted } =
        await setupInterruptedShell(count, inherited);
      replayOneUpdatePerRecord();
      const { agent, agentPromise } = await spawnAgent();
      try {
        const response = (await agent.loadSession({
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            'qwen.session.loadReplayMode': 'bulk',
            'qwen.session.loadReplayHideInherited': hide,
            ...(count - inherited > 200
              ? { 'qwen.session.loadReplayPageSize': 200 }
              : {}),
          },
        })) as { _meta?: Record<string, { updates: unknown[] }> };
        const updates = response._meta?.['qwen.session.loadReplay']?.updates;
        const marker = join(dir, 'shell-bg_aaaa0001.reported');
        if (!persist) {
          expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();
          expect(updates).toHaveLength(200);
          expect(lastSessionMock?.sendUpdate).toHaveBeenCalledOnce();
          await expect(readFile(marker, 'utf8')).resolves.toContain('1');
        } else {
          expect(recordBackgroundTaskCompleted).toHaveBeenCalledOnce();
          expect(updates).toHaveLength(201);
          expect(lastSessionMock?.sendUpdate).not.toHaveBeenCalled();
          await expect(readFile(marker, 'utf8')).rejects.toMatchObject({
            code: 'ENOENT',
          });
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
        await rm(temp, { recursive: true, force: true });
      }
    },
  );
  it('keeps the complete non-inherited replay loadable after resume', async () => {
    const { temp, dir, recordBackgroundTaskCompleted } =
      await setupInterruptedShell(10005, 5);
    replayOneUpdatePerRecord();
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.resumeSession({ cwd: '/tmp', sessionId: 'persisted-1' });
      expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledOnce();
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });
  it('avoids a transcript write when full history cannot be measured', async () => {
    const { temp, dir, recordBackgroundTaskCompleted } =
      await setupInterruptedShell(3);
    mockHistoryReplay
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('replay unavailable'));
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
          'qwen.session.loadReplayPageSize': 1,
        },
      });
      expect(mockHistoryReplay).toHaveBeenCalledTimes(2);
      expect(recordBackgroundTaskCompleted).not.toHaveBeenCalled();
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledOnce();
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });
  it('keeps an overflow notice retryable until live delivery succeeds', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shell-replay-retry-'));
    const dir = await writeInterruptedSidecar(temp);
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
        readActiveTranscriptChain: async () => launchTranscript(),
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
        { deferReported: true },
      );
      expect(sendUpdate).toHaveBeenCalledOnce();
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await flushInterruptedShellReported(innerConfig);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
      await expect(collect()).resolves.toEqual([]);
      const marker = join(dir, 'shell-bg_aaaa0001.reported');
      await rm(marker, { force: true });
      const replayed = await appendRecoveredShellsToReplay(
        innerConfig,
        'persisted-1',
        undefined,
        4096,
        false,
        true,
      );
      expect(replayed.liveNotices).toEqual([]);
      await expect(readFile(marker, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(
        flushInterruptedShellReported(innerConfig, ['bg_aaaa0001']),
      ).resolves.toBe(1);
      await expect(readFile(marker, 'utf8')).resolves.toContain('1');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  it('keeps a full resume from overflowing the next cold load', async () => {
    const { temp, dir, innerConfig, recordBackgroundTaskCompleted } =
      await setupInterruptedShell();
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
    const { temp, dir, recordBackgroundTaskCompleted } =
      await setupInterruptedShell();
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
    const { temp, dir, recordBackgroundTaskCompleted } =
      await setupInterruptedShell();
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
  it('defers the reported marker until the acknowledging trusted client confirms restore', async () => {
    const { temp, dir, innerConfig } = await setupInterruptedShell(3);
    mockHistoryReplay
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('replay unavailable'));
    const { agent, agentPromise } = await spawnAgent('expected-capability');
    try {
      await agent.initialize({
        clientCapabilities: {
          _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
        },
      });
      await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
          'qwen.session.loadReplayPageSize': 1,
        },
      });
      expect(lastSessionMock?.sendUpdate).toHaveBeenCalledOnce();
      const marker = join(dir, 'shell-bg_aaaa0001.reported');
      await expect(readFile(marker, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await (
        agent as unknown as {
          extMethod: (
            method: string,
            params: Record<string, unknown>,
          ) => Promise<unknown>;
        }
      ).extMethod(SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered, {
        sessionId: 'persisted-1',
      });
      await expect(readFile(marker, 'utf8')).resolves.toContain('1');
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
  it('writes the reported marker immediately and rejects ack for an untrusted client', async () => {
    const { temp, dir } = await setupInterruptedShell(3);
    mockHistoryReplay
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('replay unavailable'));
    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.initialize({
        clientCapabilities: {
          _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
        },
      });
      await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
          'qwen.session.loadReplayPageSize': 1,
        },
      });
      const marker = join(dir, 'shell-bg_aaaa0001.reported');
      await expect(readFile(marker, 'utf8')).resolves.toContain('1');
      await expect(
        (
          agent as unknown as {
            extMethod: (
              method: string,
              params: Record<string, unknown>,
            ) => Promise<unknown>;
          }
        ).extMethod(SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered, {
          sessionId: 'persisted-1',
        }),
      ).rejects.toThrow('trusted private ACP parent');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await rm(temp, { recursive: true, force: true });
    }
  });
});
