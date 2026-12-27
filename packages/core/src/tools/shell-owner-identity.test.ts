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
import {
  shellOwnerIdentity,
  shellOwnerIdentityBase,
} from './shell-owner-identity.js';
describe('shellOwnerIdentity', () => {
  it('resolves synchronous owner fields without reading the transcript', async () => {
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
      } as unknown as Config;
      const identity = await runWithAgentContext('agent-a', () =>
        runWithAgentLaunchPromptId('sess-1', 'sess-1########2', () =>
          Promise.resolve(shellOwnerIdentityBase(config)),
        ),
      );
      expect(identity).toEqual({
        ownerAgentId: 'agent-a',
        ownerPromptId: 'sess-1########2',
        ownerCallId: 'call_agent',
      });
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
  it('falls back to the legacy workflow agent id when toolUseId is absent', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'shell-owner-'));
    try {
      const agentId = 'workflow-agent-0123456789abcdef-call_agent';
      writeAgentMeta(getAgentMetaPath(projectDir, 'sess-1', agentId), {
        agentId,
        agentType: 'workflow',
        description: 'legacy',
        parentSessionId: 'sess-1',
        rootPromptId: 'sess-1########2',
        parentAgentId: null,
        createdAt: new Date().toISOString(),
        workflowOwner: { pid: 1, hostname: 'legacy' },
      });
      const config = {
        getSessionId: () => 'sess-1',
        storage: { getProjectDir: () => projectDir },
      } as unknown as Config;
      const identity = await runWithAgentContext(agentId, () =>
        runWithAgentLaunchPromptId('sess-1', 'sess-1########2', () =>
          Promise.resolve(shellOwnerIdentityBase(config)),
        ),
      );
      expect(identity.ownerCallId).toBe('call_agent');
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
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
  it('prefers the delegation record whose turn matches the launch prompt id', async () => {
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
      const delegation = {
        functionCall: {
          id: 'call_agent',
          name: 'agent',
          args: {},
        },
      };
      const config = {
        getSessionId: () => 'sess-1',
        storage: { getProjectDir: () => projectDir },
        getChatRecordingService: () => ({
          readActiveTranscriptChain: async () => [
            { type: 'user', promptId: 'sess-1########2' },
            {
              type: 'assistant',
              uuid: 'assistant-record-original',
              message: { parts: [delegation] },
            },
            { type: 'user', promptId: 'sess-1########3' },
            {
              type: 'assistant',
              uuid: 'assistant-record-reused',
              message: { parts: [delegation] },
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
        ownerRecordUuid: 'assistant-record-original',
      });
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
  it('captures the delegation when no launch prompt id is set', async () => {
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
              uuid: 'assistant-record-1',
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
          ],
        }),
      } as unknown as Config;
      const identity = await runWithAgentContext('agent-a', () =>
        shellOwnerIdentity(config),
      );
      expect(identity).toEqual({
        ownerAgentId: 'agent-a',
        ownerCallId: 'call_agent',
        ownerRecordUuid: 'assistant-record-1',
      });
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
  it('never throws when owner lookup fails before shell registration', async () => {
    const config = {
      getSessionId: () => 'sess-1',
      storage: {
        getProjectDir: () => {
          throw new Error('project dir unavailable');
        },
      },
    } as unknown as Config;
    const identity = await runWithAgentContext('agent-a', () =>
      shellOwnerIdentity(config),
    );
    expect(identity).toEqual({ ownerAgentId: 'agent-a' });
  });
  it('falls back to the owner agent id when session lookup itself throws', async () => {
    const config = {
      getSessionId: () => {
        throw new Error('session id unavailable');
      },
    } as unknown as Config;
    const identity = await runWithAgentContext('agent-a', () =>
      shellOwnerIdentity(config),
    );
    expect(identity).toEqual({ ownerAgentId: 'agent-a' });
  });
});
