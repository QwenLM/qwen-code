/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getAgentMetaPath,
  writeAgentMeta,
} from '../agents/agent-transcript.js';
import {
  runWithAgentContext,
  runWithAgentLaunchPromptId,
} from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import { shellOwnerIdentity } from './shell-owner-identity.js';

describe('shellOwnerIdentity', () => {
  it('captures the delegating assistant record uuid', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'shell-owner-'));
    try {
      writeAgentMeta(getAgentMetaPath(projectDir, 'sess-1', 'agent-a'), {
        agentId: 'agent-a',
        agentType: 'general-purpose',
        description: 'delegate',
        parentSessionId: 'sess-1',
        toolUseId: 'call_agent',
        rootPromptId: 'sess-1########2',
        parentAgentId: null,
        createdAt: new Date().toISOString(),
      });
      const config = {
        getSessionId: () => 'sess-1',
        storage: { getProjectDir: () => projectDir },
        getChatRecordingService: () => ({
          readActiveTranscriptChain: async () => [
            {
              type: 'assistant',
              uuid: 'record-old',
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
            {
              type: 'assistant',
              uuid: 'assistant-record-1',
              message: {
                parts: [
                  {
                    functionCall: {
                      id: 'call_agent',
                      name: 'tool_call',
                      args: { name: 'task', arguments: { prompt: 'x' } },
                    },
                  },
                ],
              },
            },
          ],
        }),
      } as unknown as Config;
      const identity = await runWithAgentContext('agent-a', () =>
        runWithAgentLaunchPromptId('sess-1', 'sess-1########2', () =>
          shellOwnerIdentity(config),
        ),
      );
      expect(identity).toEqual({
        ownerAgentId: 'agent-a',
        ownerPromptId: 'sess-1########2',
        ownerCallId: 'call_agent',
        ownerRecordUuid: 'assistant-record-1',
      });
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
