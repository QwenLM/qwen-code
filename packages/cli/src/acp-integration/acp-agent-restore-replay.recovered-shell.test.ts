/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  spawnAgent,
} from './__tests__/acp-restore-fixture.js';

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
});
