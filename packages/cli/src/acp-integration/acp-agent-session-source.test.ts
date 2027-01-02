/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockMcpPoolDrainAll,
  mockMcpApprovals,
  mockMcpServerRequiresOAuth,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  bootAcpAgent,
  setupSourceMocks,
  bootInitializedAcpAgent,
  makeSessionSettings,
  lastSessionMock,
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import {
  MCPServerConfig,
  type SessionService,
  MCPDiscoveryState,
  MCPServerStatus,
  MCPOAuthTokenStorage,
  McpTransportPool,
  WorkspaceMcpBudget,
  getMCPDiscoveryState,
  getMCPServerStatus,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  type Config,
} from '@qwen-code/qwen-code-core';
import { SESSION_SOURCE_META_KEY } from '@qwen-code/acp-bridge';
import { DAEMON_OWNED_STANDALONE_CREATION_KEY } from '@qwen-code/acp-bridge/sessionSource';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../runtime/agent-session-source.js';
import type { McpServer } from '@agentclientprotocol/sdk';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { onMcpEventAttendance } from '@qwen-code/qwen-code-core/mcp/events/attendance.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('source methods require the trusted daemon parent before resolving a session', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod('qwen/session/sources/list', { sessionId }),
      ).resolves.toEqual({
        sourceError: {
          code: 'source_persistence_unavailable',
          message: 'Session source operation failed',
        },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('binds sources before tool discovery and persists owner-session metadata through internal methods', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const { innerConfig, recording } = await setupSourceMocks(sessionId);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(
      innerConfig.setSessionSourceServiceFactory.mock.invocationCallOrder[0],
    ).toBeLessThan(innerConfig.initialize.mock.invocationCallOrder[0]!);
    await expect(
      agent.extMethod('qwen/session/sources/list', { sessionId }),
    ).resolves.toEqual({ revision: 0, sources: [] });
    const created = await agent.extMethod('qwen/session/sources/upsert', {
      sessionId,
      input: {
        title: 'Docs',
        locator: { type: 'workspace_file', workspacePath: 'README.md' },
      },
    });
    expect(created).toMatchObject({ revision: 1, change: 'created' });
    expect(recording.recordSessionSourcesSnapshot).toHaveBeenCalledOnce();
    await expect(
      agent.extMethod('qwen/session/sources/upsert', {
        sessionId,
        input: {
          title: 'Docs',
          locator: { type: 'url', url: 'file:///secret' },
        },
      }),
    ).resolves.toMatchObject({ sourceError: { code: 'invalid_source' } });
    await expect(
      agent.extMethod('qwen/session/sources/remove', {
        sessionId,
        sourceId: (created['source'] as { id: string }).id,
      }),
    ).resolves.toEqual({ revision: 2, removed: true });
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds standalone sources only after activation and registers their tool', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const { innerConfig, recording } = await setupSourceMocks(sessionId);
    innerConfig.getSessionSourceType = vi.fn().mockReturnValue('standalone');
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    try {
      await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      });
      expect(innerConfig.setSessionSourceServiceFactory).not.toHaveBeenCalled();
      await lastSessionMock!.installManagedConversationActivation.mock.calls[0]![0]();
      expect(
        innerConfig.setSessionSourceServiceFactory.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        innerConfig.activateProvisionalWorkspace.mock.invocationCallOrder[0]!,
      );
      expect(innerConfig.registerSessionSourceTool).toHaveBeenCalledOnce();
      expect(innerConfig.getLlmClient().setTools).toHaveBeenCalledOnce();
      expect(
        innerConfig.getLlmClient().setTools.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        innerConfig.registerSessionSourceTool.mock.invocationCallOrder[0]!,
      );
      expect(
        innerConfig.getLlmClient().refreshStartupContextReminder,
      ).toHaveBeenCalledOnce();
      expect(
        innerConfig.getLlmClient().refreshStartupContextReminder.mock
          .invocationCallOrder[0],
      ).toBeGreaterThan(
        innerConfig.getLlmClient().setTools.mock.invocationCallOrder[0]!,
      );
      await expect(
        agent.extMethod('qwen/session/sources/upsert', {
          sessionId,
          input: {
            title: 'Docs',
            locator: { type: 'workspace_file', workspacePath: 'README.md' },
          },
        }),
      ).resolves.toMatchObject({ revision: 1, change: 'created' });
      expect(recording.recordSessionSourcesSnapshot).toHaveBeenCalledOnce();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('keeps source identity on the bound workspace after a live cwd change', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const { innerConfig } = await setupSourceMocks(sessionId);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    try {
      const workspaceCwd = path.resolve('/tmp');
      await agent.newSession({ cwd: workspaceCwd, mcpServers: [] });
      const input = {
        title: 'Docs',
        locator: { type: 'workspace_file', workspacePath: 'README.md' },
      };
      const before = await agent.extMethod('qwen/session/sources/upsert', {
        sessionId,
        input,
      });
      innerConfig.getTargetDir.mockReturnValue(
        path.join(workspaceCwd, 'subdir'),
      );
      const after = await agent.extMethod('qwen/session/sources/upsert', {
        sessionId,
        input,
      });
      expect(after).toMatchObject({
        revision: 1,
        change: 'unchanged',
        source: before['source'],
      });
      expect(after['source']).toMatchObject({ workspaceCwd });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('skips source copying only when chat recording is disabled, retaining route errors', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(undefined);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod('qwen/session/sources/copy', { sessionId }),
      ).resolves.toEqual({ warnings: [] });
      await expect(
        agent.extMethod('qwen/session/sources/list', { sessionId }),
      ).resolves.toMatchObject({
        sourceError: { code: 'source_persistence_unavailable' },
      });
      innerConfig.getChatRecordingService.mockReturnValue(
        {} as ReturnType<typeof innerConfig.getChatRecordingService>,
      );
      await expect(
        agent.extMethod('qwen/session/sources/copy', { sessionId }),
      ).resolves.toMatchObject({
        sourceError: { code: 'source_persistence_unavailable' },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('validates fork ownership and preserves durable copy results when temporary cleanup fails', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const targetSessionId = '22222222-2222-4222-8222-222222222222';
    const { innerConfig } = await setupSourceMocks(sessionId);
    const loadSession = vi
      .fn()
      .mockResolvedValue({ conversation: { messages: [] } });
    innerConfig.getSessionService.mockReturnValue({
      loadSession,
    } as unknown as SessionService);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    const internals = agent as unknown as {
      newSessionConfig: (...args: unknown[]) => Promise<Config>;
      cleanupUnstoredConfig: (config: Config) => Promise<void>;
    };
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const list = vi.fn().mockResolvedValue({ sources: [] });
      innerConfig.getSessionSourceService.mockReturnValue({ list });
      const copyFrom = vi
        .fn()
        .mockResolvedValue({ warnings: ['Copied with an omission'] });
      const targetConfig = {
        getSessionSourceService: () => ({ copyFrom }),
      } as unknown as Config;
      const bootstrap = vi
        .spyOn(internals, 'newSessionConfig')
        .mockResolvedValue(targetConfig);
      const cleanup = vi
        .spyOn(internals, 'cleanupUnstoredConfig')
        .mockRejectedValue(new Error('cleanup failed'));
      const request = {
        sessionId,
        targetSessionId,
        targetCwd: '/tmp',
        attachmentIds: [],
      };
      await expect(
        agent.extMethod('qwen/session/sources/copy', request),
      ).resolves.toEqual({ warnings: [] });
      expect(bootstrap).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();
      list.mockResolvedValue({ sources: [{ title: 'Docs' }] });
      await expect(
        agent.extMethod('qwen/session/sources/copy', {
          ...request,
          targetCwd: '/other',
        }),
      ).resolves.toHaveProperty('sourceError');
      expect(loadSession).not.toHaveBeenCalled();
      await expect(
        agent.extMethod('qwen/session/sources/copy', request),
      ).resolves.toHaveProperty('sourceError');
      expect(bootstrap).not.toHaveBeenCalled();
      loadSession.mockResolvedValue({
        conversation: { messages: [{ forkedFrom: { sessionId } }] },
      });
      await expect(
        agent.extMethod('qwen/session/sources/copy', request),
      ).resolves.toEqual({ warnings: ['Copied with an omission'] });
      expect(copyFrom).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledWith(targetConfig);
      copyFrom.mockRejectedValueOnce(new Error('persistence failed'));
      await expect(
        agent.extMethod('qwen/session/sources/copy', request),
      ).resolves.toHaveProperty('sourceError');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('sessionArtifactsPersist records artifact events and snapshots', async () => {
    const sessionId = 'session-A';
    const recording = {
      flush: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactEvent: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactSnapshot: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();
    const eventPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: 1,
      recordedAt: '2026-07-04T00:00:00.000Z',
      changes: [],
      // The derived count must ride the payload through the persist handler
      // to the recorder (this suite's normalizeEventPayload mock is a
      // pass-through; the real normalizer's count preservation is pinned in
      // core's session-artifact-persistence.test.ts).
      artifactCount: 3,
    };
    const snapshotPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: 2,
      recordedAt: '2026-07-04T00:00:01.000Z',
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
    };

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'event',
        payload: eventPayload,
      }),
    ).resolves.toEqual({ sessionId, persisted: true, kind: 'event' });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'snapshot',
        payload: snapshotPayload,
      }),
    ).resolves.toEqual({ sessionId, persisted: true, kind: 'snapshot' });

    expect(recording.recordSessionArtifactEvent).toHaveBeenCalledWith(
      eventPayload,
    );
    expect(recording.recordSessionArtifactSnapshot).toHaveBeenCalledWith(
      snapshotPayload,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects malformed event and snapshot payloads', async () => {
    const sessionId = 'session-A';
    const recording = {
      flush: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactEvent: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactSnapshot: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'event',
        payload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId,
          sequence: 1,
          changes: [],
        },
      }),
    ).rejects.toThrowError(/Invalid or missing artifact persist payload/);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'snapshot',
        payload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId,
          sequence: 2,
          recordedAt: '2026-07-04T00:00:01.000Z',
          changes: [],
        },
      }),
    ).rejects.toThrowError(/Invalid or missing artifact persist payload/);

    expect(recording.recordSessionArtifactEvent).not.toHaveBeenCalled();
    expect(recording.recordSessionArtifactSnapshot).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects payloads for a different session', async () => {
    const sessionId = 'session-A';
    const recording = {
      flush: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactEvent: vi.fn().mockResolvedValue(undefined),
      recordSessionArtifactSnapshot: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'event',
        payload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId: 'session-B',
          sequence: 1,
          recordedAt: '2026-07-04T00:00:00.000Z',
          changes: [],
        },
      }),
    ).rejects.toThrowError(/Invalid or missing artifact persist payload/);

    expect(recording.recordSessionArtifactEvent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionParent rejects a missing session id', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        parentSessionId: 'parent-A',
      }),
    ).rejects.toThrowError(/Invalid or missing sessionId/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionParent rejects a missing or empty parent session id', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        sessionId: 'session-A',
      }),
    ).rejects.toThrowError(/Invalid or missing parentSessionId/);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        sessionId: 'session-A',
        parentSessionId: '',
      }),
    ).rejects.toThrowError(/Invalid or missing parentSessionId/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionParent records the parent lineage via an awaited durable write', async () => {
    const sessionId = 'session-A';
    const recording = {
      flush: vi.fn().mockResolvedValue(undefined),
      recordParentSession: vi.fn().mockReturnValue(true),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        sessionId,
        parentSessionId: 'parent-A',
        personInitiated: true,
      }),
    ).resolves.toEqual({
      sessionId,
      parentSessionId: 'parent-A',
      persisted: true,
    });

    // `recordParentSession` awaits the durable write internally, so the handler
    // no longer issues a separate `flush()`.
    expect(recording.recordParentSession).toHaveBeenCalledWith(
      'parent-A',
      true,
    );
    expect(recording.flush).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionParent reports persisted:false when chat recording is unavailable', async () => {
    const sessionId = 'session-A';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        sessionId,
        parentSessionId: 'parent-A',
      }),
    ).resolves.toEqual({
      sessionId,
      parentSessionId: 'parent-A',
      persisted: false,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionParent reports persisted:false when recordParentSession returns false', async () => {
    const sessionId = 'session-A';
    const recording = {
      flush: vi.fn().mockResolvedValue(undefined),
      recordParentSession: vi.fn().mockReturnValue(false),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
        sessionId,
        parentSessionId: 'parent-A',
      }),
    ).resolves.toEqual({
      sessionId,
      parentSessionId: 'parent-A',
      persisted: false,
    });

    expect(recording.recordParentSession).toHaveBeenCalledWith(
      'parent-A',
      false,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([false, true])(
    'classifies an unconfirmed source write with recording available=%s',
    async (available) => {
      const sessionId = 'session-A';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getChatRecordingService = vi
        .fn()
        .mockReturnValue(
          available
            ? { recordSessionSource: vi.fn().mockResolvedValue(false) }
            : undefined,
        );
      const { agent, agentPromise } = await bootAcpAgent();
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
          sessionId,
          sourceType: 'scheduled_task',
        }),
      ).resolves.toEqual({
        sessionId,
        sourceType: 'scheduled_task',
        persisted: false,
        reason: available ? 'write_not_confirmed' : 'recording_unavailable',
      });
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('enables the dedicated screen tool for a compatible Live source', async () => {
    const sessionId = 'session-A';
    const recording = {
      recordSessionSource: vi.fn().mockResolvedValue(true),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
        sessionId,
        sourceType: 'default',
        sourceId: 'realtime_voice:p1:h1:a1:call-1',
      }),
    ).resolves.toMatchObject({ persisted: true });

    expect(lastSessionMock?.enableLiveScreenContext).toHaveBeenCalledOnce();
    expect(recording.recordSessionSource).toHaveBeenCalledWith(
      'default',
      'realtime_voice:p1:h1:a1:call-1',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['standalone', AGENT_HOST_SESSION_SOURCE_TYPE])(
    'rejects direct mutation to the reserved %s source',
    async (sourceType) => {
      const sessionId = 'session-A';
      const recording = {
        recordSessionSource: vi.fn().mockResolvedValue(true),
      };
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
      const { agent, agentPromise } = await bootAcpAgent();

      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
          sessionId,
          sourceType,
        }),
      ).rejects.toThrow(
        sourceType === 'standalone'
          ? '`standalone` is reserved for daemon-owned session creation'
          : '`agent-host` is reserved for daemon-owned host creation',
      );

      expect(recording.recordSessionSource).not.toHaveBeenCalled();
      expect(lastSessionMock?.enableLiveScreenContext).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('rejects forged daemon-owned standalone creation from an untrusted parent', async () => {
    await setupSessionMocks('11111111-1111-4111-8111-111111111111');
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
    );

    await expect(
      agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      }),
    ).rejects.toThrow(
      '`standalone` is reserved for daemon-owned session creation',
    );
    expect(loadCliConfig).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    [AGENT_HOST_SESSION_SOURCE_TYPE, 'daemon-owned host creation'],
    [AGENT_SESSION_SOURCE_TYPE, 'daemon-owned workspace agent creation'],
  ] as const)(
    'rejects forged %s creation from an untrusted parent',
    async (sourceType, reason) => {
      await setupSessionMocks('11111111-1111-4111-8111-111111111111');
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
      );

      await expect(
        agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: {
            [SESSION_SOURCE_META_KEY]: { sourceType },
          },
        }),
      ).rejects.toThrow(`\`${sourceType}\` is reserved for ${reason}`);
      expect(loadCliConfig).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('accepts standalone creation and source persistence from the trusted parent', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const recording = {
      recordSessionSource: vi.fn().mockResolvedValue(true),
    };
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getSessionSourceType = vi.fn().mockReturnValue('standalone');
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
      _meta: {
        [SESSION_SOURCE_META_KEY]: {
          sourceType: 'standalone',
          [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
        },
      },
    });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
        sessionId,
        sourceType: 'standalone',
        [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
      }),
    ).resolves.toMatchObject({ persisted: true });

    expect(innerConfig.setSessionSource).toHaveBeenCalledWith(
      'standalone',
      undefined,
    );
    expect(recording.recordSessionSource).toHaveBeenCalledWith(
      'standalone',
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('initializes trusted agent-host sessions without ambient executable inputs', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const getRuntimeMcpServers = vi.fn().mockReturnValue({
      bootstrap: new MCPServerConfig('node', ['bootstrap.js']),
    });
    Object.assign(mockConfig, { getRuntimeMcpServers });
    const addRuntimeMcpServer = vi.fn();
    const setMcpTransportPool = vi.fn();
    Object.assign(innerConfig, {
      addRuntimeMcpServer,
      setMcpTransportPool,
    });
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );

    try {
      await agent.newSession({
        cwd: '/tmp',
        mcpServers: [
          {
            name: 'injected',
            command: 'node',
            args: ['injected.js'],
            env: [],
          } as unknown as McpServer,
        ],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: AGENT_HOST_SESSION_SOURCE_TYPE,
          },
        },
      });

      const configCall = vi.mocked(loadCliConfig).mock.calls.at(-1)!;
      expect(configCall[1]).toMatchObject({
        experimentalLsp: false,
        mcpConfig: undefined,
      });
      expect(configCall[3]).toEqual([]);
      expect(configCall[4]).toEqual({});
      expect(configCall[5]).toBeUndefined();
      expect(configCall[6]).toBeUndefined();
      expect(configCall[9]).toEqual(
        expect.objectContaining({ agentHostReadOnly: true }),
      );
      expect(configCall[10]).toBeUndefined();
      expect(innerConfig.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          skipHooks: true,
          skipMcpDiscovery: true,
          skipSkillManager: true,
          skipFileCheckpointing: true,
          lenientToolWarmup: true,
          sendSdkMcpMessage: undefined,
        }),
      );
      expect(innerConfig.setSessionSource).toHaveBeenCalledWith(
        AGENT_HOST_SESSION_SOURCE_TYPE,
        undefined,
      );
      expect(innerConfig.setArtifactSnapshotsEnabled).toHaveBeenCalledWith(
        false,
      );
      expect(getRuntimeMcpServers).not.toHaveBeenCalled();
      expect(addRuntimeMcpServer).not.toHaveBeenCalled();
      expect(setMcpTransportPool).not.toHaveBeenCalled();
      expect(innerConfig.waitForMcpReady).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('defers standalone new-session workspace setup until managed activation', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getSessionSourceType = vi.fn().mockReturnValue('standalone');
    innerConfig.activateProvisionalWorkspace = vi
      .fn()
      .mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );

    try {
      await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      });

      expect(innerConfig.refreshAuth).not.toHaveBeenCalled();
      expect(innerConfig.getLlmClient().initialize).not.toHaveBeenCalled();
      expect(innerConfig.activateProvisionalWorkspace).not.toHaveBeenCalled();
      expect(innerConfig.setFileSystemService).not.toHaveBeenCalled();
      expect(
        lastSessionMock?.installManagedConversationActivation,
      ).toHaveBeenCalledOnce();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('defers standalone reasoning options until the generation config is available', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getSessionSourceType = vi.fn().mockReturnValue('standalone');
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn().mockReturnValue(undefined);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );

    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      })) as {
        configOptions: Array<{ id: string; options: Array<{ value: string }> }>;
      };

      expect(session.configOptions.map((option) => option.id)).toEqual([
        'mode',
        'model',
      ]);
      expect(innerConfig.refreshAuth).not.toHaveBeenCalled();

      innerConfig.getContentGeneratorConfig.mockReturnValue({
        thinkingMandatory: true,
      });
      const context = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionContext,
        { sessionId },
      )) as {
        state: {
          configOptions: Array<{
            id: string;
            options: Array<{ value: string }>;
          }>;
        };
      };
      const reasoningOption = context.state.configOptions.find(
        (option) => option.id === 'reasoning_effort',
      );

      expect(reasoningOption).toBeDefined();
      expect(
        reasoningOption?.options.some((option) => option.value === 'none'),
      ).toBe(false);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('persists trusted direct Realtime dialogue without prompting the backend', async () => {
    const sessionId = 'session-A';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    const entries = [
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '你好！' },
    ];

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript, {
        sessionId,
        entries,
        model: 'qwen3.5-omni-plus-realtime',
      }),
    ).resolves.toEqual({ sessionId, persisted: 2 });

    expect(
      lastSessionMock?.appendLiveConversationTranscript,
    ).toHaveBeenCalledWith(entries, 'qwen3.5-omni-plus-realtime');
    expect(lastSessionMock?.prompt).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('lets the trusted daemon bridge queue a worker completion', async () => {
    const sessionId = 'session-A';
    await setupSessionMocks(sessionId);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification, {
        sessionId,
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-1',
        status: 'completed',
        kind: 'agent',
        label: 'research worker',
      }),
    ).resolves.toEqual({ sessionId, accepted: true });
    expect(lastSessionMock!.enqueueBackgroundNotification).toHaveBeenCalledWith(
      {
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-1',
        status: 'completed',
        kind: 'agent',
        label: 'research worker',
      },
    );
    const fromSession = { sessionId: 'source-B', workspaceCwd: '/tmp/source' };
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification, {
        sessionId,
        displayText: 'Session replied.',
        modelText:
          '<task-notification><result>Done</result></task-notification>',
        taskId: 'worker-reply',
        status: 'completed',
        kind: 'agent',
        fromSession,
        sentMessageContext: '<sent-message>Original text</sent-message>',
      }),
    ).resolves.toEqual({ sessionId, accepted: true });
    expect(
      lastSessionMock!.enqueueBackgroundNotification,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modelText:
          '<task-notification><result>Done</result></task-notification>',
        sentMessageContext: '<sent-message>Original text</sent-message>',
        structured: { fromSession },
      }),
    );
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification, {
        sessionId,
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-2',
        status: 'completed',
        kind: 'agent',
        label: '   ',
      }),
    ).rejects.toThrowError(/Invalid background notification label/);
    expect(
      lastSessionMock!.enqueueBackgroundNotification,
    ).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects background notifications from an untrusted ACP client before parsing the payload', async () => {
    const sessionId = 'session-A';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification, {
        sessionId: 42,
        displayText: null,
        modelText: { hidden: 'forged model text' },
        taskId: [],
        status: 'running',
        kind: 'forged',
      }),
    ).rejects.toThrowError(/trusted private ACP parent/);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification, {
        sessionId,
        displayText: 'Forged worker completion.',
        modelText: '<task-notification>hidden injection</task-notification>',
        taskId: 'forged-worker',
        status: 'completed',
        kind: 'agent',
      }),
    ).rejects.toThrowError(/trusted private ACP parent/);
    expect(
      lastSessionMock?.enqueueBackgroundNotification,
    ).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([true, false])(
    'reports attendance only from a trusted parent (%s)',
    async (trusted) => {
      const sessionId = 'session-A';
      await setupSessionMocks(sessionId);
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
        trusted ? 'trusted-capability' : undefined,
      );
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        const attended = vi.fn();
        onMcpEventAttendance(lastSessionMock!.getConfig(), attended);
        const method = SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted;
        const attendanceKeys = ['a'.repeat(64)];
        if (trusted) {
          await expect(
            agent.extMethod(method, { sessionId: 'other' }),
          ).rejects.toThrow(/Unknown session/);
          expect(attended).not.toHaveBeenCalled();
          await expect(
            agent.extMethod(method, { sessionId, attendanceKeys: ['invalid'] }),
          ).rejects.toThrow(/Invalid event IDs/);
          expect(attended).not.toHaveBeenCalled();
          await expect(
            agent.extMethod(method, { sessionId, attendanceKeys }),
          ).resolves.toEqual({});
          await expect(
            agent.extMethod(method, { sessionId, attendanceKeys }),
          ).resolves.toEqual({});
          expect(attended).toHaveBeenCalledOnce();
        } else {
          await expect(
            agent.extMethod(method, { sessionId, attendanceKeys }),
          ).rejects.toThrow(/trusted private ACP parent/);
          expect(attended).not.toHaveBeenCalled();
        }
        expect(lastSessionMock!.prompt).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('lets the trusted daemon bridge write a session agent record', async () => {
    const sessionId = 'session-A';
    await setupSessionMocks(sessionId);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const request = {
      kind: 'agent_message',
      recordKey: 'run-1:result',
      modelText: '<agent_message from="claude-B">done</agent_message>',
      payload: {
        displayText: 'done',
        author: { agentId: 'agent-1', name: 'claude-B' },
        runId: 'run-1',
        status: 'completed',
      },
    };
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionExternalRecord, {
        sessionId,
        ...request,
      }),
    ).resolves.toEqual({ sessionId, recordId: 'record-1', created: true });
    expect(lastSessionMock!.appendExternalRecord).toHaveBeenCalledWith(request);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionExternalRecord, {
        sessionId,
        ...request,
        payload: { ...request.payload, status: 'running' },
      }),
    ).rejects.toThrowError(/Invalid agent_message payload.status/);
    expect(lastSessionMock!.appendExternalRecord).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects session agent records from an untrusted ACP client', async () => {
    const sessionId = 'session-A';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionExternalRecord, {
        sessionId,
        kind: 'agent_mention',
        recordKey: 'forged',
        modelText: '<agent_mention>forged</agent_mention>',
        payload: { displayText: 'forged', mentionedAgentIds: [] },
      }),
    ).rejects.toThrowError(/trusted private ACP parent/);
    expect(lastSessionMock?.appendExternalRecord).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports whether the workspace MCP login belongs to the configured endpoint', async () => {
    const savedEndpoint = 'https://calendar.example.test/mcp';
    setMockConfig({
      ...mockConfig,
      getMcpServers: () => ({
        matching: { httpUrl: savedEndpoint, oauth: { enabled: true } },
        different: {
          httpUrl: 'https://other.example.test/mcp',
          oauth: { enabled: true },
        },
      }),
      isMcpServerDisabled: () => false,
      getResourceRegistry: () => undefined,
      getPromptRegistry: () => undefined,
    } as unknown as Config);
    vi.mocked(MCPOAuthTokenStorage).mockImplementationOnce(
      () =>
        ({
          getCredentials: vi
            .fn()
            .mockResolvedValue({ mcpServerUrl: savedEndpoint }),
        }) as unknown as MCPOAuthTokenStorage,
    );
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await vi.mocked(getMCPServerStatus).withImplementation(
        () => MCPServerStatus.DISCONNECTED,
        async () => {
          const status = await agent.extMethod(
            SERVE_STATUS_EXT_METHODS.workspaceMcp,
            {},
          );
          expect(status).toMatchObject({
            servers: [
              {
                name: 'matching',
                mcpStatus: 'disconnected',
                hasOAuthTokens: true,
                hasOAuthTokensForEndpoint: true,
              },
              {
                name: 'different',
                mcpStatus: 'disconnected',
                hasOAuthTokens: true,
                hasOAuthTokensForEndpoint: false,
              },
            ],
          });
          expect(status['servers']).not.toContainEqual(
            expect.objectContaining({ requiresAuth: true }),
          );
        },
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('status ext methods expose workspace and session snapshots without secrets', async () => {
    vi.mocked(getMCPDiscoveryState).mockReturnValue(
      MCPDiscoveryState.COMPLETED,
    );
    vi.mocked(getMCPServerStatus).mockImplementation((name: string) =>
      name === 'disabled'
        ? MCPServerStatus.DISCONNECTED
        : MCPServerStatus.CONNECTED,
    );
    const agentSettings = makeSessionSettings();
    const sessionSettings = makeSessionSettings({
      mcpServers: {},
      skills: {
        defaultDisabled: ['session-skill'],
        disabled: ['session-locked-skill'],
      },
    });
    Object.assign(agentSettings, {
      systemDefaults: {
        settings: { mcpServers: { 'session-mcp': {} } },
      },
    });
    Object.assign(sessionSettings, {
      user: {
        settings: { mcpServers: { 'session-mcp': {} } },
      },
    });
    vi.mocked(sessionSettings.forScope).mockImplementation((scope) => {
      const scopedSettings = {
        mcpServers: {},
        ...(scope === SettingScope.User
          ? { skills: { disabled: ['session-locked-skill'] } }
          : {}),
      };
      return {
        settings: scopedSettings,
        originalSettings: scopedSettings,
        path: `/settings/${scope}.json`,
      };
    });
    vi.mocked(loadSettings).mockReturnValue(agentSettings);
    const workspaceMcpManager = {
      getServerStatus: vi.fn((name: string) =>
        name === 'disabled' || name === 'session-mcp'
          ? MCPServerStatus.DISCONNECTED
          : MCPServerStatus.CONNECTED,
      ),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 4,
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(5),
      getMcpBudgetMode: vi.fn().mockReturnValue('warn'),
    };
    const sessionMcpManager = {
      getServerStatus: vi.fn().mockReturnValue(MCPServerStatus.DISCONNECTED),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.NOT_STARTED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 1,
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(2),
      getMcpBudgetMode: vi.fn().mockReturnValue('warn'),
    };
    vi.mocked(McpTransportPool).mockImplementationOnce(
      () =>
        ({
          drainAll: mockMcpPoolDrainAll,
          getSnapshot: vi.fn().mockReturnValue({
            total: 1,
            subprocessCount: 1,
            byName: {
              'session-mcp': {
                entryCount: 1,
                entrySummary: [
                  {
                    entryIndex: 0,
                    refs: 1,
                    status: MCPServerStatus.DISCONNECTED,
                  },
                ],
              },
            },
          }),
          releaseSession: vi.fn(),
          restartByName: vi.fn().mockResolvedValue([]),
          getBudget: vi.fn().mockReturnValue(undefined),
        }) as unknown as InstanceType<typeof McpTransportPool>,
    );
    vi.mocked(WorkspaceMcpBudget).mockImplementationOnce(
      () =>
        ({
          getReservedCount: vi.fn().mockReturnValue(9),
          getBudget: vi.fn().mockReturnValue(10),
          getMode: vi.fn().mockReturnValue('warn'),
          getRefusedServerNames: vi.fn().mockReturnValue([]),
        }) as unknown as InstanceType<typeof WorkspaceMcpBudget>,
    );
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '10';
    const cachedSkills = [
      {
        name: 'review',
        description: 'Review code',
        level: 'project',
        argumentHint: '[path]',
        disableModelInvocation: false,
        body: 'secret skill body',
        filePath: '/secret/SKILL.md',
        skillRoot: '/secret',
        hooks: { pre: ['secret-hook'] },
      },
      {
        name: 'manual-only',
        description: 'Manual only',
        level: 'project',
        argumentHint: '[topic]',
        disableModelInvocation: true,
        body: 'manual secret body',
        filePath: '/manual/SKILL.md',
      },
      {
        name: 'disabled-skill',
        description: 'Disabled by settings',
        level: 'project',
        disableModelInvocation: false,
        body: 'disabled secret body',
        filePath: '/disabled/SKILL.md',
      },
      {
        // Post-`SkillManager` shape: `name` is the registry identity and the
        // authored spelling rides alongside, because registration qualifies
        // extension skills unconditionally.
        name: 'gsd-core:gsd-audit-uat',
        authoredName: 'gsd-audit-uat',
        description: 'Cross-phase audit',
        level: 'extension',
        extensionName: 'gsd-core',
        extensionDisplayName: 'GSD Core',
        disableModelInvocation: false,
        body: 'extension secret body',
        filePath: '/ext/gsd-core/skills/gsd-audit-uat/SKILL.md',
      },
      {
        name: 'gsd-core:gsd-display-stale',
        authoredName: 'gsd-display-stale',
        description: 'Display-name stale extension skill',
        level: 'extension',
        extensionName: 'gsd-core',
        extensionDisplayName: 'GSD Core',
        disableModelInvocation: false,
        body: 'display stale body',
        filePath: '/ext/gsd-core/skills/gsd-display-stale/SKILL.md',
      },
    ];
    const extensionRefreshCache = vi.fn().mockResolvedValue(undefined);
    const skillRefreshCache = vi.fn().mockResolvedValue(undefined);
    const getCachedSkills = vi.fn().mockReturnValue(cachedSkills);
    const refreshCacheIfSourcesChanged = vi.fn().mockResolvedValue(false);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      storage: { getProjectRoot: vi.fn().mockReturnValue('/work/status') },
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: extensionRefreshCache,
        refreshCacheIfSourcesChanged,
      }),
      getMcpServers: vi.fn().mockReturnValue({
        docs: {
          command: 'node',
          args: ['server.js'],
          env: { TOKEN: 'secret-token' },
          description: 'Docs server',
          extensionName: 'docs-ext',
        },
        remote: {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer secret' },
          scope: 'workspace',
        },
        disabled: {
          command: 'node',
          args: ['disabled.js'],
        },
        malformed: {
          command: 'node',
          description: 123,
          extensionName: { name: 'bad-ext' },
        },
        'session-mcp': {
          httpUrl: 'https://workspace.example.com/mcp',
        },
      }),
      isMcpServerDisabled: vi
        .fn()
        .mockImplementation((name: string) => name === 'disabled'),
      getDisabledSkillNames: vi
        .fn()
        .mockReturnValue(new Set(['disabled-skill'])),
      isSkillEnabled: vi.fn(
        (skill: { name: string }) => skill.name !== 'disabled-skill',
      ),
      getSkillManager: vi.fn().mockReturnValue({
        refreshCache: skillRefreshCache,
        getCachedSkills,
      }),
      getExtensions: vi.fn().mockReturnValue([
        {
          id: 'gsd-core',
          name: 'gsd-core',
          displayName: 'GSD Core',
          version: '1.0.0',
          isActive: false,
          path: '/ext/gsd-core',
          config: { name: 'gsd-core', version: '1.0.0' },
          contextFiles: [],
          skills: [
            {
              name: 'gsd-audit-uat',
              description: 'Cross-phase audit',
              level: 'extension',
              disableModelInvocation: false,
              body: 'extension secret body',
              filePath: '/ext/gsd-core/skills/gsd-audit-uat/SKILL.md',
            },
            {
              name: 'gsd-display-stale',
              description: 'Display-name stale extension skill',
              level: 'extension',
              disableModelInvocation: false,
              body: 'display stale body',
              filePath: '/ext/gsd-core/skills/gsd-display-stale/SKILL.md',
            },
            {
              name: 'gsd-config-only',
              description: 'Config-only extension skill',
              level: 'extension',
              disableModelInvocation: false,
              body: 'config only body',
              filePath: '/ext/gsd-core/skills/gsd-config-only/SKILL.md',
            },
          ],
        },
        {
          id: 'gsd-tools',
          name: 'gsd-tools',
          displayName: 'GSD Core',
          version: '1.0.0',
          isActive: false,
          path: '/ext/gsd-tools',
          config: { name: 'gsd-tools', version: '1.0.0' },
          contextFiles: [],
          skills: [
            {
              name: 'gsd-config-only',
              description: 'Colliding config-only extension skill',
              level: 'extension',
              disableModelInvocation: false,
              body: 'colliding config only body',
              filePath: '/ext/gsd-tools/skills/gsd-config-only/SKILL.md',
            },
          ],
        },
      ]),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          label: 'Qwen Plus',
          description: 'General coding model',
          authType: 'qwen',
          contextWindowSize: 65_536,
          baseUrl: 'https://user:sk-secret@api.example.com',
          envKey: 'DASHSCOPE_API_KEY',
        },
      ]),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getResourceRegistry: vi.fn().mockReturnValue({
        getResourcesByServer: (name: string) =>
          name === 'docs'
            ? [
                {
                  uri: 'file:///docs/intro.md',
                  name: 'Intro',
                  title: 'Introduction',
                  description: 'Getting started',
                  mimeType: 'text/markdown',
                  size: 1024,
                  serverName: 'docs',
                },
                { uri: 'file:///docs/api.md', serverName: 'docs' },
              ]
            : [],
      }),
      getPromptRegistry: vi.fn().mockReturnValue({
        getPromptsByServer: (name: string) =>
          name === 'docs' ? [{ name: 'summarize', serverName: 'docs' }] : [],
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(workspaceMcpManager),
      }),
    } as unknown as Config);

    const agentPromise = runAcpAgent(mockConfig, agentSettings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];

    mockMcpApprovals.getState.mockReturnValue('pending');

    const sessionConfig = {
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/session-only'),
      getWorkingDir: vi.fn().mockReturnValue('/work/session-only'),
      getSessionId: vi.fn().mockReturnValue('session-only'),
      getMcpServers: vi.fn().mockReturnValue({
        'session-mcp': {
          httpUrl: 'https://session.example.com/mcp',
          headers: { Authorization: 'Bearer session-secret' },
          oauth: { enabled: true },
        },
      }),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getDisabledSkillNames: vi
        .fn()
        .mockReturnValue(new Set(['session-skill', 'session-locked-skill'])),
      isSkillEnabled: vi.fn().mockReturnValue(false),
      getSkillManager: vi.fn().mockReturnValue({
        refreshCache: vi.fn().mockResolvedValue(undefined),
        getCachedSkills: vi.fn().mockReturnValue([
          {
            name: 'session-skill',
            description: 'Session-only skill',
            level: 'project',
            disableModelInvocation: false,
            body: 'session skill secret body',
            filePath: '/work/session-only/.qwen/skills/session-skill/SKILL.md',
          },
          {
            name: 'session-locked-skill',
            description: 'Session user-disabled skill',
            level: 'project',
            disableModelInvocation: false,
            body: 'session locked skill secret body',
            filePath:
              '/work/session-only/.qwen/skills/session-locked-skill/SKILL.md',
          },
        ]),
      }),
      getExtensions: vi.fn().mockReturnValue([]),
      getResourceRegistry: vi.fn().mockReturnValue({
        getResourcesByServer: vi.fn().mockReturnValue([]),
      }),
      getPromptRegistry: vi.fn().mockReturnValue({
        getPromptsByServer: vi.fn().mockReturnValue([]),
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(sessionMcpManager),
      }),
    } as unknown as Config;
    const agentSessions = (
      agent as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions;
    agentSessions.set('session-only', {
      getConfig: () => sessionConfig,
      getSettings: () => sessionSettings,
    });
    agentSessions.set('other-session', {
      getConfig: () =>
        ({
          ...sessionConfig,
          getTargetDir: vi.fn().mockReturnValue('/work/other-session'),
          getWorkingDir: vi.fn().mockReturnValue('/work/other-session'),
          getSessionId: vi.fn().mockReturnValue('other-session'),
          getResourceRegistry: vi.fn().mockReturnValue({
            getResourcesByServer: (name: string) =>
              name === 'session-mcp'
                ? [{ uri: 'file:///other-session', serverName: name }]
                : [],
          }),
          getPromptRegistry: vi.fn().mockReturnValue({
            getPromptsByServer: (name: string) =>
              name === 'session-mcp'
                ? [{ name: 'other-session-prompt', serverName: name }]
                : [],
          }),
        }) as unknown as Config,
    });
    const agentStatusState = agent as unknown as {
      workspaceMcpDiscoveryError: string | undefined;
      pendingMcpAuthentications: Map<string, unknown>;
      mcpAuthenticationResults: Map<
        string,
        { state: 'succeeded' | 'failed'; error?: string }
      >;
    };
    agentStatusState.workspaceMcpDiscoveryError = 'workspace discovery failed';
    agentStatusState.pendingMcpAuthentications.set('session-mcp', {});
    agentStatusState.mcpAuthenticationResults.set('session-mcp', {
      state: 'failed',
      error: 'other session authentication failed',
    });
    mockMcpServerRequiresOAuth.set('session-mcp', true);

    const mcp = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceMcp,
      {},
    );
    const mcpResources = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
      { serverName: 'docs' },
    );
    const mcpResourcesMissing = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
      { serverName: 'not-configured' },
    );
    const skills = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceSkills,
      {},
    )) as unknown as ServeWorkspaceSkillsStatus;
    const skillsAgain = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceSkills,
      {},
    )) as unknown as ServeWorkspaceSkillsStatus;
    const sessionResources = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionResources,
      { sessionId: 'session-only' },
    );
    agentStatusState.pendingMcpAuthentications.delete('session-mcp');
    const sessionResourcesAfterAuthFailure = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionResources,
      { sessionId: 'session-only' },
    );
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionResources, {}),
    ).rejects.toThrow('Invalid or missing sessionId');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionResources, {
        sessionId: 'missing-session',
      }),
    ).rejects.toThrow('Session not found for id: missing-session');
    const providers = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      {},
    );

    expect(mcp).toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      discoveryState: 'completed',
      clientCount: 9,
      clientBudget: 10,
      budgetMode: 'warn',
      servers: [
        {
          kind: 'mcp_server',
          status: 'ok',
          name: 'docs',
          mcpStatus: 'connected',
          transport: 'stdio',
          disabled: false,
          description: 'Docs server',
          extensionName: 'docs-ext',
          resourceCount: 2,
          promptCount: 1,
        },
        {
          kind: 'mcp_server',
          status: 'warning',
          name: 'remote',
          mcpStatus: 'disconnected',
          transport: 'http',
          disabled: false,
          approvalState: 'pending',
          resourceCount: 0,
          promptCount: 0,
        },
        {
          kind: 'mcp_server',
          status: 'disabled',
          name: 'disabled',
          mcpStatus: 'disconnected',
          transport: 'stdio',
          disabled: true,
        },
        {
          kind: 'mcp_server',
          status: 'ok',
          name: 'malformed',
          mcpStatus: 'connected',
          transport: 'stdio',
          disabled: false,
        },
        {
          kind: 'mcp_server',
          status: 'error',
          name: 'session-mcp',
          mcpStatus: 'disconnected',
          transport: 'http',
          disabled: false,
          hasOAuthTokens: false,
          requiresAuth: true,
          authenticationState: 'pending',
          entryCount: 1,
          entrySummary: [
            {
              entryIndex: 0,
              refs: 1,
              status: 'disconnected',
            },
          ],
          resourceCount: 1,
          promptCount: 1,
        },
      ],
      errors: [{ kind: 'mcp', status: 'error' }],
    });
    expect(JSON.stringify(mcp)).not.toContain('secret-token');
    expect(JSON.stringify(mcp)).not.toContain('Authorization');
    expect(JSON.stringify(mcp)).not.toContain('bad-ext');

    // The resources drill-down returns metadata-only entries (serverName is
    // implied by the request, not echoed into each item).
    expect(mcpResources).toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      serverName: 'docs',
      initialized: true,
      acpChannelLive: true,
      resources: [
        {
          uri: 'file:///docs/intro.md',
          name: 'Intro',
          title: 'Introduction',
          description: 'Getting started',
          mimeType: 'text/markdown',
          size: 1024,
        },
        { uri: 'file:///docs/api.md' },
      ],
    });
    expect(
      (mcpResources as { resources: Array<Record<string, unknown>> })
        .resources[1],
    ).not.toHaveProperty('serverName');

    // An unconfigured server name returns an error cell and does NOT fall
    // back to scanning other servers/sessions.
    expect(mcpResourcesMissing).toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      serverName: 'not-configured',
      initialized: true,
      acpChannelLive: true,
      resources: [],
      errors: [{ kind: 'mcp_resources', status: 'error' }],
    });

    expect(skills).toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      skills: expect.arrayContaining([
        expect.objectContaining({
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review code',
          level: 'project',
          argumentHint: '[path]',
          modelInvocable: true,
          installedPath: '/secret/SKILL.md',
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'ok',
          name: 'manual-only',
          description: 'Manual only',
          level: 'project',
          argumentHint: '[topic]',
          modelInvocable: false,
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'disabled',
          name: 'disabled-skill',
          description: 'Disabled by settings',
          level: 'project',
          modelInvocable: true,
          installedPath: '/disabled/SKILL.md',
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'disabled',
          name: 'gsd-core:gsd-audit-uat',
          description: 'Cross-phase audit',
          level: 'extension',
          extensionName: 'gsd-core',
          extensionDisplayName: 'GSD Core',
          modelInvocable: true,
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'disabled',
          name: 'gsd-core:gsd-display-stale',
          description: 'Display-name stale extension skill',
          level: 'extension',
          extensionName: 'gsd-core',
          extensionDisplayName: 'GSD Core',
          modelInvocable: true,
          installedPath: '/ext/gsd-core/skills/gsd-display-stale/SKILL.md',
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'disabled',
          name: 'gsd-core:gsd-config-only',
          description: 'Config-only extension skill',
          level: 'extension',
          extensionName: 'gsd-core',
          extensionDisplayName: 'GSD Core',
          modelInvocable: true,
          installedPath: '/ext/gsd-core/skills/gsd-config-only/SKILL.md',
        }),
        expect.objectContaining({
          kind: 'skill',
          status: 'disabled',
          name: 'gsd-tools:gsd-config-only',
          description: 'Colliding config-only extension skill',
          level: 'extension',
          extensionName: 'gsd-tools',
          extensionDisplayName: 'GSD Core',
          modelInvocable: true,
          installedPath: '/ext/gsd-tools/skills/gsd-config-only/SKILL.md',
        }),
      ]),
    });
    // These two skills are in the cached registry *and* in the deactivated
    // `gsd-core` manifest, so they must appear once. The registry row is keyed
    // by the qualified name and the manifest row by the authored one, so the
    // duplicate this guards against lands under a different spelling — count
    // both, or the assertion passes on a list that emitted the skill twice.
    expect(
      skills.skills.filter(
        (skill) =>
          skill.name === 'gsd-core:gsd-audit-uat' ||
          skill.name === 'gsd-audit-uat',
      ),
    ).toHaveLength(1);
    expect(
      skills.skills.filter(
        (skill) =>
          skill.name === 'gsd-core:gsd-display-stale' ||
          skill.name === 'gsd-display-stale',
      ),
    ).toHaveLength(1);
    expect(
      skills.skills.filter(
        (skill) =>
          skill.name === 'gsd-core:gsd-config-only' ||
          skill.name === 'gsd-tools:gsd-config-only',
      ),
    ).toHaveLength(2);
    expect(skillsAgain).toEqual(skills);
    expect(getCachedSkills).toHaveBeenCalledTimes(2);
    // Each workspace or session read validates that the extension sources
    // have not moved, but an unchanged answer must not cascade into an
    // extension or skill refresh.
    expect(refreshCacheIfSourcesChanged).toHaveBeenCalledTimes(4);
    expect(extensionRefreshCache).not.toHaveBeenCalled();
    expect(skillRefreshCache).not.toHaveBeenCalled();
    expect(JSON.stringify(skills)).not.toContain('secret skill body');
    expect(JSON.stringify(skills)).not.toContain('manual secret body');
    expect(JSON.stringify(skills)).not.toContain('disabled secret body');
    expect(JSON.stringify(skills)).not.toContain('extension secret body');
    expect(JSON.stringify(skills)).not.toContain('display stale body');
    expect(JSON.stringify(skills)).not.toContain('config only body');
    expect(JSON.stringify(skills)).not.toContain('colliding config only body');
    expect(JSON.stringify(skills)).not.toContain('"skillRoot"');
    expect(JSON.stringify(skills)).not.toContain('secret-hook');

    expect(sessionResources).toMatchObject({
      v: 1,
      sessionId: 'session-only',
      workspaceCwd: '/work/session-only',
      skills: {
        workspaceCwd: '/work/session-only',
        initialized: true,
        skills: expect.arrayContaining([
          expect.objectContaining({
            name: 'session-skill',
            description: 'Session-only skill',
            status: 'disabled',
            disabledReason: 'default',
          }),
          expect.objectContaining({
            name: 'session-locked-skill',
            description: 'Session user-disabled skill',
            status: 'disabled',
            disabledReason: 'hard',
            lockedScope: 'user',
          }),
        ]),
      },
      mcp: {
        workspaceCwd: '/work/session-only',
        initialized: true,
        discoveryState: 'not_started',
        clientCount: 1,
        clientBudget: 2,
        budgetMode: 'warn',
        servers: [
          expect.objectContaining({
            name: 'session-mcp',
            mcpStatus: 'disconnected',
            configOrigin: 'user_settings',
            resourceCount: 0,
            promptCount: 0,
          }),
        ],
      },
    });
    const sessionMcp = (
      sessionResources as unknown as {
        mcp: { servers: Array<Record<string, unknown>> };
      }
    ).mcp;
    const sessionMcpServer = sessionMcp.servers[0];
    expect(sessionMcpServer).not.toHaveProperty('entryCount');
    expect(sessionMcpServer).not.toHaveProperty('entrySummary');
    expect(sessionMcpServer).not.toHaveProperty('hasOAuthTokens');
    expect(sessionMcpServer).not.toHaveProperty('requiresAuth');
    expect(sessionMcpServer).not.toHaveProperty('authenticationState');
    expect(sessionMcpServer).not.toHaveProperty('authenticationError');
    expect(sessionMcp).not.toHaveProperty('errors');
    const sessionMcpAfterAuthFailure = (
      sessionResourcesAfterAuthFailure as unknown as {
        mcp: { servers: Array<Record<string, unknown>> };
      }
    ).mcp.servers[0];
    expect(sessionMcpAfterAuthFailure).not.toHaveProperty(
      'authenticationState',
    );
    expect(sessionMcpAfterAuthFailure).not.toHaveProperty(
      'authenticationError',
    );
    expect(vi.mocked(MCPOAuthTokenStorage)).toHaveBeenCalledTimes(1);
    // The bootstrap Config's storage root IS its target dir in production, so
    // this read takes the own-workspace branch: no skip options.
    expect(loadSettings).toHaveBeenCalledWith('/work/status');
    expect(loadSettings).not.toHaveBeenCalledWith('/work/session-only');
    expect(loadSettings).not.toHaveBeenCalledWith(
      '/work/session-only',
      expect.anything(),
    );
    expect(JSON.stringify(sessionResources)).not.toContain('docs');
    expect(JSON.stringify(sessionResources)).not.toContain('review');
    expect(JSON.stringify(sessionResources)).not.toContain('session-secret');
    expect(JSON.stringify(sessionResources)).not.toContain(
      'session skill secret body',
    );
    expect(JSON.stringify(sessionResources)).not.toContain(
      'session locked skill secret body',
    );
    expect(JSON.stringify(sessionResourcesAfterAuthFailure)).not.toContain(
      'other session authentication failed',
    );

    expect(providers).toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      current: { authType: 'qwen', modelId: 'qwen-plus(qwen)' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen',
          current: true,
          models: [
            {
              modelId: 'qwen-plus(qwen)',
              baseModelId: 'qwen-plus',
              name: 'Qwen Plus',
              description: 'General coding model',
              contextLimit: 65_536,
              baseUrl: 'https://api.example.com',
              envKey: 'DASHSCOPE_API_KEY',
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(providers)).not.toContain('sk-secret');
    mockConnectionState.resolve();
    await agentPromise;
  });
});
