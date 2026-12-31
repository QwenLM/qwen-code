/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from './acp-session-bridge.js';
import type {
  ServeSessionAgentsStatus,
  ServeSessionAgentTrace,
  ServeSessionContextStatus,
  ServeSessionContextUsageStatus,
  ServeSessionLspStatus,
  ServeSessionResourcesStatus,
  ServeSessionStatsStatus,
  ServeSessionSupportedCommandsStatus,
  ServeSessionTasksStatus,
} from '@qwen-code/acp-bridge/status';
import type { ServeOptions } from './types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

describe('createServeApp', () => {
  describe('read-only status routes', () => {
    it('returns read-only session snapshots from the bridge', async () => {
      const context: ServeSessionContextStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        state: { models: { currentModelId: 'qwen3' } },
      };
      const commands: ServeSessionSupportedCommandsStatus = {
        v: 1,
        sessionId: 's-1',
        availableCommands: [
          {
            name: 'init',
            description: 'Initialize',
            input: null,
            _meta: { source: 'builtin' },
          },
        ],
        availableSkills: ['review'],
      };
      const stats: ServeSessionStatsStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        sessionStartTimeMs: 1_700_000_000_000,
        durationMs: 1200,
        promptCount: 2,
        models: {},
        sources: [],
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
        files: {
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
        },
        skills: {
          totalCalls: 3,
          totalSuccess: 2,
          totalFail: 1,
          byName: {
            review: { count: 2, success: 1, fail: 1 },
            testing: { count: 1, success: 1, fail: 0 },
          },
        },
      };
      const tasks: ServeSessionTasksStatus = {
        v: 1,
        sessionId: 's-1',
        now: 1_700_000_000_000,
        tasks: [
          {
            kind: 'shell',
            id: 'sh-1',
            label: 'npm test',
            description: 'npm test',
            status: 'running',
            startTime: 1_699_999_999_000,
            runtimeMs: 1_000,
            outputFile: '/tmp/sh-1.log',
            command: 'npm test',
            cwd: WS_BOUND,
            pid: 123,
          },
        ],
      };
      const agents: ServeSessionAgentsStatus = {
        v: 1,
        sessionId: 's-1',
        now: 1_700_000_000_000,
        tasks: [],
      };
      const agentTrace: ServeSessionAgentTrace = {
        v: 1,
        sessionId: 's-1',
        nodes: [],
        rootAgentIds: [],
        warnings: [],
      };
      const lsp: ServeSessionLspStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        enabled: true,
        configuredServers: 1,
        readyServers: 1,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'typescript',
            status: 'READY',
            languages: ['typescript'],
            transport: 'stdio',
            command: 'typescript-language-server',
          },
        ],
      };
      const resources: ServeSessionResourcesStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        skills: {
          v: 1,
          workspaceCwd: WS_BOUND,
          initialized: true,
          skills: [],
        },
        mcp: {
          v: 1,
          workspaceCwd: WS_BOUND,
          initialized: true,
          discoveryState: 'completed',
          servers: [],
        },
      };
      const bridge = fakeBridge({
        sessionContextImpl: async () => context,
        sessionSupportedCommandsImpl: async () => commands,
        sessionStatsImpl: async () => stats,
        sessionTasksImpl: async () => tasks,
        sessionAgentsImpl: async () => agents,
        sessionAgentTraceImpl: async () => agentTrace,
        sessionLspImpl: async () => lsp,
        sessionResourcesImpl: async () => resources,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const contextRes = await request(app)
        .get('/session/s-1/context')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const commandsRes = await request(app)
        .get('/session/s-1/supported-commands')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const statsRes = await request(app)
        .get('/session/s-1/stats')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const tasksRes = await request(app)
        .get('/session/s-1/tasks')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const agentsRes = await request(app)
        .get('/session/s-1/agents')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const agentTraceRes = await request(app)
        .get('/session/s-1/agent-trace?rootAgentId=root-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const invalidAgentTraceRes = await request(app)
        .get('/session/s-1/agent-trace?rootAgentId=')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const workflowTasksRes = await request(app)
        .get('/session/s-1/tasks?includeWorkflows=true')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const lspRes = await request(app)
        .get('/session/s-1/lsp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const resourcesRes = await request(app)
        .get('/session/s-1/resources')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(contextRes.status).toBe(200);
      expect(contextRes.body).toEqual(context);
      expect(commandsRes.status).toBe(200);
      expect(commandsRes.headers['cache-control']).toBe('no-store');
      expect(commandsRes.body).toEqual(commands);
      expect(statsRes.status).toBe(200);
      expect(statsRes.headers['cache-control']).toBe('private, no-cache');
      expect(statsRes.body).toEqual(stats);
      expect(tasksRes.status).toBe(200);
      expect(tasksRes.body).toEqual(tasks);
      expect(agentsRes.status).toBe(200);
      expect(agentsRes.body).toEqual(agents);
      expect(agentTraceRes.status).toBe(200);
      expect(agentTraceRes.body).toEqual(agentTrace);
      expect(invalidAgentTraceRes.status).toBe(400);
      expect(workflowTasksRes.status).toBe(200);
      expect(workflowTasksRes.body).toEqual(tasks);
      expect(lspRes.status).toBe(200);
      expect(lspRes.body).toEqual(lsp);
      expect(resourcesRes.status).toBe(200);
      expect(resourcesRes.body).toEqual(resources);
      expect(bridge.sessionContextCalls).toEqual(['s-1']);
      expect(bridge.sessionSupportedCommandsCalls).toEqual(['s-1']);
      expect(bridge.sessionStatsCalls).toEqual(['s-1']);
      expect(bridge.sessionTasksCalls).toEqual(['s-1', 's-1']);
      expect(bridge.sessionAgentsCalls).toEqual(['s-1']);
      expect(bridge.sessionAgentTraceCalls).toEqual([
        { sessionId: 's-1', rootAgentId: 'root-1' },
      ]);
      expect(bridge.sessionTasksOptions).toEqual([
        { includeWorkflows: false },
        { includeWorkflows: true },
      ]);
      expect(bridge.sessionLspCalls).toEqual(['s-1']);
      expect(bridge.sessionResourcesCalls).toEqual(['s-1']);
    });

    it('dispatches read-only session snapshots through the live owner runtime', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        summaryImpl: (sessionId) => {
          if (sessionId !== 's-secondary')
            throw new SessionNotFoundError(sessionId);
          return {
            sessionId,
            workspaceCwd: WS_DIFFERENT,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          };
        },
        sessionContextImpl: async (sessionId) => ({
          v: 1,
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          state: { owner: 'secondary' },
        }),
        sessionResourcesImpl: async (sessionId) => ({
          v: 1,
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          skills: {
            v: 1,
            workspaceCwd: WS_DIFFERENT,
            initialized: true,
            skills: [],
          },
          mcp: {
            v: 1,
            workspaceCwd: WS_DIFFERENT,
            initialized: true,
            servers: [],
          },
        }),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const primaryRuntimeRead = vi.spyOn(
        primaryBridge,
        'getSessionTaskRuntime',
      );
      const secondaryRuntimeRead = vi.spyOn(
        secondaryBridge,
        'getSessionTaskRuntime',
      );
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .get('/session/s-secondary/context')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const resourcesRes = await request(app)
        .get('/session/s-secondary/resources')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      const runtimeRes = await request(app)
        .get('/session/s-secondary/tasks/bg_1/runtime')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(runtimeRes.status).toBe(200);
      expect(runtimeRes.body).toEqual({
        v: 1,
        sessionId: 's-secondary',
        taskId: 'bg_1',
        runtime: { outputTail: 'ready' },
      });
      expect(secondaryRuntimeRead).toHaveBeenCalledWith('s-secondary', 'bg_1');
      expect(primaryRuntimeRead).not.toHaveBeenCalled();
      const missingRes = await request(app)
        .get('/session/missing/tasks/bg_1/runtime')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(missingRes.status).toBe(404);
      expect(secondaryRuntimeRead).toHaveBeenCalledTimes(1);
      expect(primaryRuntimeRead).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        sessionId: 's-secondary',
        workspaceCwd: WS_DIFFERENT,
        state: { owner: 'secondary' },
      });
      expect(primaryBridge.sessionContextCalls).toEqual([]);
      expect(secondaryBridge.sessionContextCalls).toEqual(['s-secondary']);
      expect(resourcesRes.status).toBe(200);
      expect(resourcesRes.body.workspaceCwd).toBe(WS_DIFFERENT);
      expect(primaryBridge.sessionResourcesCalls).toEqual([]);
      expect(secondaryBridge.sessionResourcesCalls).toEqual(['s-secondary']);
    });

    it('surfaces live owner scan failures as structured bridge errors on owner-routed reads', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        summaryImpl: () => {
          throw new Error('summary exploded');
        },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .get('/session/s-secondary/context')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(500);
      expect(res.body.error).toContain('summary exploded');
      expect(secondaryBridge.sessionContextCalls).toEqual([]);
    });

    it('returns session context-usage from the bridge', async () => {
      const usage: ServeSessionContextUsageStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        usage: {
          modelName: 'qwen3',
          totalTokens: 5000,
          contextWindowSize: 200000,
          breakdown: {
            systemPrompt: 2000,
            builtinTools: 500,
            mcpTools: 200,
            memoryFiles: 300,
            skills: 500,
            messages: 1500,
            freeSpace: 195000,
            autocompactBuffer: 0,
          },
          builtinTools: [{ name: 'Read', tokens: 100 }],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
        },
        formattedText: 'Context: 5000/200000 tokens',
      };
      const bridge = fakeBridge({
        sessionContextUsageImpl: async () => usage,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/s-1/context-usage')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(usage);
      expect(bridge.sessionContextUsageCalls).toEqual(['s-1']);
    });

    it('passes detail query param to context-usage bridge call', async () => {
      let receivedOpts: { detail?: boolean } | undefined;
      const bridge = fakeBridge({
        sessionContextUsageImpl: async (sessionId, opts) => {
          receivedOpts = opts;
          return {
            v: 1 as const,
            sessionId,
            workspaceCwd: WS_BOUND,
            usage: {
              modelName: 'qwen3',
              totalTokens: 0,
              contextWindowSize: 200000,
              breakdown: {
                systemPrompt: 0,
                builtinTools: 0,
                mcpTools: 0,
                memoryFiles: 0,
                skills: 0,
                messages: 0,
                freeSpace: 200000,
                autocompactBuffer: 0,
              },
              builtinTools: [],
              mcpTools: [],
              memoryFiles: [],
              skills: [],
              showDetails: true,
            },
            formattedText: '',
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      await request(app)
        .get('/session/s-1/context-usage?detail=true')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(receivedOpts).toEqual({ detail: true });
    });

    it('maps missing sessions on read-only session routes to 404', async () => {
      const bridge = fakeBridge({
        sessionContextImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        sessionSupportedCommandsImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        sessionStatsImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        sessionTasksImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        sessionLspImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        sessionResourcesImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const contextRes = await request(app)
        .get('/session/missing/context')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const commandsRes = await request(app)
        .get('/session/missing/supported-commands')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const statsRes = await request(app)
        .get('/session/missing/stats')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const tasksRes = await request(app)
        .get('/session/missing/tasks')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const lspRes = await request(app)
        .get('/session/missing/lsp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const resourcesRes = await request(app)
        .get('/session/missing/resources')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(contextRes.status).toBe(404);
      expect(contextRes.body.sessionId).toBe('missing');
      expect(commandsRes.status).toBe(404);
      expect(commandsRes.body.sessionId).toBe('missing');
      expect(statsRes.status).toBe(404);
      expect(statsRes.body.sessionId).toBe('missing');
      expect(tasksRes.status).toBe(404);
      expect(tasksRes.body.sessionId).toBe('missing');
      expect(lspRes.status).toBe(404);
      expect(lspRes.body.sessionId).toBe('missing');
      expect(resourcesRes.status).toBe(404);
      expect(resourcesRes.body.sessionId).toBe('missing');
    });

    it('rejects task cancellation with invalid kind', async () => {
      const bridge = fakeBridge();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/tasks/task-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ kind: 'other' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        '`kind` must be "agent", "shell", "monitor", "workflow", or "cron"',
      );
      expect(bridge.cancelSessionTaskCalls).toEqual([]);
    });

    it('cancels a cron task through the bridge', async () => {
      const bridge = fakeBridge({
        cancelSessionTaskImpl: async () => ({ cancelled: true }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .post('/session/s-1/tasks/cron-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ kind: 'cron' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cancelled: true });
      expect(bridge.cancelSessionTaskCalls).toEqual([
        {
          sessionId: 's-1',
          taskId: 'cron-1',
          taskKind: 'cron',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it.each([
      { kind: 'agent', source: 'wakeup' },
      { kind: 'cron', source: 'unsupported' },
    ])('rejects invalid kind/source combinations: %j', async (body) => {
      const bridge = fakeBridge({
        cancelSessionTaskImpl: async () => ({ cancelled: true }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .post('/session/s-1/tasks/task-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        '`source` must be "cron" or "wakeup" for a cron task',
      );
      expect(bridge.cancelSessionTaskCalls).toEqual([]);
    });

    it('forwards the selected cron wakeup source through the bridge', async () => {
      const bridge = fakeBridge({
        cancelSessionTaskImpl: async () => ({ cancelled: true }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .post('/session/s-1/tasks/shared-source/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ kind: 'cron', source: 'wakeup' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cancelled: true });
      expect(bridge.cancelSessionTaskCalls).toEqual([
        {
          sessionId: 's-1',
          taskId: 'shared-source',
          taskKind: 'cron',
          context: { clientId: 'client-1' },
          source: 'wakeup',
        },
      ]);
    });

    it('cancels a workflow task through the bridge', async () => {
      const bridge = fakeBridge({
        cancelSessionTaskImpl: async () => ({ cancelled: true }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .post('/session/s-1/tasks/task-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ kind: 'workflow' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cancelled: true });
      expect(bridge.cancelSessionTaskCalls).toEqual([
        {
          sessionId: 's-1',
          taskId: 'task-1',
          taskKind: 'workflow',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('passes a percent-encoded extension workflow name through decoded', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .get(`/session/s-1/saved-workflows/${encodeURIComponent('gcp:audit')}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ sessionId: 's-1', name: 'gcp:audit' });
      expect(bridge.sessionSavedWorkflowCalls).toEqual([
        { sessionId: 's-1', name: 'gcp:audit' },
      ]);
    });

    it('reads a saved workflow definition and fails closed for an untrusted workspace', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const res = await request(app)
        .get('/session/s-1/saved-workflows/deep-review')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        sessionId: 's-1',
        name: 'deep-review',
        workflow: {
          source: 'project',
          scriptPath: `${WS_BOUND}/.qwen/workflows/deep-review.js`,
          meta: { name: 'deep-review', description: 'd' },
        },
      });
      expect(bridge.sessionSavedWorkflowCalls).toEqual([
        { sessionId: 's-1', name: 'deep-review' },
      ]);

      const untrustedBridge = fakeBridge();
      const untrustedApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: untrustedBridge, primaryWorkspaceTrusted: false },
      );
      const closedRes = await request(untrustedApp)
        .get('/session/s-1/saved-workflows/deep-review')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(closedRes.status).toBe(200);
      expect(closedRes.body).toEqual({
        v: 1,
        sessionId: 's-1',
        name: 'deep-review',
        workflow: null,
      });
      expect(untrustedBridge.sessionSavedWorkflowCalls).toEqual([]);
    });

    it('controls live runs, saved definitions, and history through one route', async () => {
      const bridge = fakeBridge({
        controlSessionWorkflowTaskImpl: async (_sessionId, _taskId, action) =>
          action === 'pause'
            ? { changed: true, status: 'pausing' }
            : { changed: true, status: 'running' },
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );

      const pauseRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ action: 'pause' });
      const resumeRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'resume' });
      const retryRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'retry' });
      const rerunRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'rerun' });
      const deleteRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'delete-history' });
      const runSavedRes = await request(app)
        .post('/session/s-1/tasks/deep-review/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({
          action: 'run-saved',
          args: { question: 'which tables grew?' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
        });
      const runScriptRes = await request(app)
        .post('/session/s-1/tasks/definition-7/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({
          action: 'run-script',
          script: 'return 1',
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
        });
      const badActionRes = await request(app)
        .post('/session/s-1/tasks/task-1/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'run-anything' });

      expect(pauseRes.status).toBe(200);
      expect(pauseRes.body).toEqual({ changed: true, status: 'pausing' });
      expect(resumeRes.status).toBe(200);
      expect(resumeRes.body).toEqual({ changed: true, status: 'running' });
      expect(retryRes.status).toBe(200);
      expect(retryRes.body).toEqual({ changed: true, status: 'running' });
      expect(rerunRes.status).toBe(200);
      expect(rerunRes.body).toEqual({ changed: true, status: 'running' });
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body).toEqual({ changed: true, status: 'running' });
      expect(runSavedRes.status).toBe(200);
      expect(runSavedRes.body).toEqual({ changed: true, status: 'running' });
      expect(runScriptRes.status).toBe(200);
      expect(runScriptRes.body).toEqual({ changed: true, status: 'running' });
      expect(badActionRes.status).toBe(400);
      expect(badActionRes.body.error).toContain('"run-script"');
      // The start input reaches the runtime only for the two start actions;
      // a control action's call carries none, as it did before it existed.
      expect(bridge.controlSessionWorkflowTaskCalls).toEqual([
        {
          sessionId: 's-1',
          taskId: 'task-1',
          action: 'pause',
          context: { clientId: 'client-1' },
        },
        { sessionId: 's-1', taskId: 'task-1', action: 'resume' },
        { sessionId: 's-1', taskId: 'task-1', action: 'retry' },
        { sessionId: 's-1', taskId: 'task-1', action: 'rerun' },
        { sessionId: 's-1', taskId: 'task-1', action: 'delete-history' },
        {
          sessionId: 's-1',
          taskId: 'deep-review',
          action: 'run-saved',
          input: {
            args: { question: 'which tables grew?' },
            sourceRef: { id: 'definition-7', revision: 'rev-3' },
          },
        },
        {
          sessionId: 's-1',
          taskId: 'definition-7',
          action: 'run-script',
          input: {
            script: 'return 1',
            sourceRef: { id: 'definition-7', revision: 'rev-3' },
          },
        },
      ]);
    });

    it('fails the Workflow surfaces closed for an untrusted primary workspace', async () => {
      const bridge = fakeBridge({
        sessionSupportedCommandsImpl: async (sessionId) => ({
          v: 1 as const,
          sessionId,
          availableCommands: [
            {
              name: 'init',
              description: 'Initialize',
              input: null,
              _meta: { source: 'builtin' },
            },
            {
              name: 'workflows',
              description: 'Manage workflows',
              input: null,
              _meta: { source: 'builtin' },
            },
          ],
          availableSkills: [],
          workflowsEnabled: true,
          savedWorkflows: [{ name: 'slow-phases', source: 'project' as const }],
        }),
        cancelSessionTaskImpl: async () => ({ cancelled: true }),
        controlSessionWorkflowTaskImpl: async () => ({
          changed: true,
          status: 'running',
          taskId: 'wf-1',
        }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge,
          workspaceRegistry: createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'primary-id',
              workspaceCwd: WS_BOUND,
              primary: true,
              trusted: false,
              bridge,
            }),
          ]),
        },
      );

      const commandsRes = await request(app)
        .get('/session/s-1/supported-commands')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
      const runSavedRes = await request(app)
        .post('/session/s-1/tasks/slow-phases/workflow-action')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'run-saved' });
      const cancelRes = await request(app)
        .post('/session/s-1/tasks/wf-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ kind: 'workflow' });
      const tasksRes = await request(app)
        .get('/session/s-1/tasks?includeWorkflows=true')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(commandsRes.status).toBe(200);
      expect(commandsRes.body).toMatchObject({
        workflowsEnabled: false,
        savedWorkflows: [],
      });
      expect(commandsRes.body.availableCommands).toEqual([
        expect.objectContaining({ name: 'init' }),
      ]);
      expect(runSavedRes.status).toBe(200);
      expect(runSavedRes.body).toEqual({ changed: false });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body).toEqual({ cancelled: false, reason: 'disabled' });
      expect(tasksRes.status).toBe(200);
      // The untrusted-workspace gate fail-closes the read path too: the
      // includeWorkflows opt-in must not reach the child.
      expect(bridge.sessionTasksOptions).toEqual([{ includeWorkflows: false }]);
      expect(bridge.controlSessionWorkflowTaskCalls).toEqual([]);
      expect(bridge.cancelSessionTaskCalls).toEqual([]);
    });

    it.each([
      ['agent%3A8', 'agent:8'],
      ['agent%2F8', 'agent/8'],
    ])(
      'resolves and cancels a virtual subagent through its routes: %s',
      async (encodedSubagentRef, subagentRef) => {
        const taskId = `general-purpose-${subagentRef}`;
        const bridge = fakeBridge({
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          }),
          cancelSessionTaskImpl: async () => ({ cancelled: true }),
        });
        const resolveSpy = vi
          .spyOn(VirtualSubagentSessions.prototype, 'resolve')
          .mockResolvedValue({
            sessionId: createVirtualSubagentSessionId('s-1', taskId),
            taskId,
            title: 'Investigate',
            status: 'running',
          });
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const resolveRes = await request(app)
            .get(`/session/s-1/subagents/${encodedSubagentRef}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          const cancelRes = await request(app)
            .post(`/session/s-1/subagents/${encodedSubagentRef}/cancel`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');

          expect(resolveRes.status).toBe(200);
          expect(resolveRes.headers['cache-control']).toBe('no-store');
          expect(resolveRes.body).toMatchObject({
            taskId,
            status: 'running',
          });
          expect(cancelRes.status).toBe(200);
          expect(cancelRes.body).toEqual({ cancelled: true });
          expect(resolveSpy).toHaveBeenCalledTimes(2);
          expect(resolveSpy.mock.calls[0]?.slice(1)).toEqual([
            's-1',
            subagentRef,
          ]);
          expect(resolveSpy.mock.calls[1]?.slice(1)).toEqual([
            's-1',
            subagentRef,
          ]);
          expect(bridge.cancelSessionTaskCalls).toEqual([
            {
              sessionId: 's-1',
              taskId,
              taskKind: 'agent',
            },
          ]);
        } finally {
          resolveSpy.mockRestore();
        }
      },
    );

    it('requires the parent runtime for virtual heartbeat and detach', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );
      const sessionId = createVirtualSubagentSessionId(
        'missing-parent',
        'agent-1',
      );

      const heartbeat = await request(app)
        .post(`/session/${sessionId}/heartbeat`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      const detach = await request(app)
        .post(`/session/${sessionId}/detach`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(heartbeat.status).toBe(404);
      expect(heartbeat.body.sessionId).toBe('missing-parent');
      expect(detach.status).toBe(404);
      expect(detach.body.sessionId).toBe('missing-parent');
    });

    it('serves virtual session stubs without calling the parent bridge', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const sessionId = createVirtualSubagentSessionId('s-1', 'agent-1');

      const context = await request(app)
        .get(`/session/${sessionId}/context`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const commands = await request(app)
        .get(`/session/${sessionId}/supported-commands`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      const heartbeat = await request(app)
        .post(`/session/${sessionId}/heartbeat`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'detail-client')
        .send({});

      expect(context.status).toBe(200);
      expect(context.body).toEqual({
        v: 1,
        sessionId,
        workspaceCwd: WS_BOUND,
        state: {},
      });
      expect(commands.status).toBe(200);
      expect(commands.headers['cache-control']).toBe('no-store');
      expect(commands.body).toEqual({
        v: 1,
        sessionId,
        availableCommands: [],
        availableSkills: [],
      });
      expect(heartbeat.status).toBe(200);
      expect(heartbeat.body).toMatchObject({
        sessionId,
        clientId: 'detail-client',
      });
      expect(heartbeat.body.lastSeenAt).toEqual(expect.any(Number));
      expect(bridge.sessionContextCalls).toEqual([]);
      expect(bridge.sessionSupportedCommandsCalls).toEqual([]);
      expect(bridge.heartbeatCalls).toEqual([]);
    });

    it('maps task cancellation bridge errors', async () => {
      const bridge = fakeBridge({
        cancelSessionTaskImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/missing/tasks/task-1/cancel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ kind: 'shell' });

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('clears a session goal through the bridge', async () => {
      const bridge = fakeBridge({
        clearSessionGoalImpl: async () => ({
          cleared: true,
          condition: 'ship it',
        }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/goal/clear')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cleared: true, condition: 'ship it' });
      expect(bridge.clearSessionGoalCalls).toEqual(['s-1']);
    });

    it('reads and controls the canonical session Goal', async () => {
      const snapshot: GoalSnapshotV2 = {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 3,
          objective: 'ship it',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 1,
          activeTimeMs: 1000,
          createdAt: 1,
          updatedAt: 2,
        },
      };
      const bridge = fakeBridge({
        getSessionGoalImpl: async () => ({ snapshot, active: null }),
        controlSessionGoalImpl: async () => ({ snapshot }),
        knownClientIds: ['client-1'],
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const read = await request(app)
        .get('/session/s-1/goal')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
      const controlled = await request(app)
        .post('/session/s-1/goal')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          action: 'pause',
          expectedGoalId: 'goal-1',
          expectedRevision: 3,
        });

      expect(read.status).toBe(200);
      expect(read.body).toEqual({ snapshot });
      expect(controlled.status).toBe(200);
      expect(controlled.body).toEqual({ snapshot });
      expect(bridge.controlSessionGoalCalls).toEqual([
        {
          sessionId: 's-1',
          request: {
            action: 'pause',
            expectedGoalId: 'goal-1',
            expectedRevision: 3,
          },
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('rejects an invalid Goal control before bridge dispatch', async () => {
      const bridge = fakeBridge();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/goal')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ action: 'pause', expectedGoalId: 'goal-1' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_goal_control_request');
      expect(bridge.controlSessionGoalCalls).toEqual([]);
    });

    it('maps goal clear bridge errors', async () => {
      const bridge = fakeBridge({
        clearSessionGoalImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/missing/goal/clear')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('returns cleared false when no session goal is active', async () => {
      const bridge = fakeBridge({
        clearSessionGoalImpl: async () => ({ cleared: false }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/goal/clear')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cleared: false });
      expect(bridge.clearSessionGoalCalls).toEqual(['s-1']);
    });

    it('continues a session through the bridge', async () => {
      const bridge = fakeBridge({
        continueSessionImpl: async () => ({
          accepted: true,
          interruption: 'interrupted_prompt',
          lastEventId: 7,
          eventEpoch: 'epoch-1',
        }),
      });
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/continue')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
        // Replay cursor + epoch token pass through untouched (DAEMON-001):
        // an accepted continuation is a cursor surface like the prompt 202.
        lastEventId: 7,
        eventEpoch: 'epoch-1',
      });
      expect(bridge.continueSessionCalls).toEqual(['s-1']);
    });

    it('forwards X-Qwen-Client-Id to continueSession', async () => {
      const bridge = fakeBridge({
        continueSessionImpl: async () => ({
          accepted: true,
          interruption: 'interrupted_prompt',
        }),
      });
      const daemonLog = fakeDaemonLog();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );

      const res = await request(app)
        .post('/session/s-1/continue')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-xyz')
        .send({
          prompt: 'must not appear in logs',
          confirmCancellation: 'legacy-daemon',
        });

      expect(res.status).toBe(200);
      // The originator + a generated promptId must reach the bridge so the
      // continuation turn is attributed and correlated like POST /prompt.
      expect(bridge.continueSessionContexts).toHaveLength(1);
      expect(bridge.continueSessionContexts[0]).toMatchObject({
        clientId: 'client-xyz',
        confirmCancellation: 'legacy-daemon',
      });
      const promptId = bridge.continueSessionContexts[0]?.promptId;
      expect(typeof promptId).toBe('string');
      expect(
        vi
          .mocked(daemonLog.info)
          .mock.calls.filter(
            ([message]) => message === 'continuation enqueued',
          ),
      ).toEqual([
        [
          'continuation enqueued',
          { sessionId: 's-1', promptId, clientId: 'client-xyz' },
        ],
      ]);
      expect(
        JSON.stringify(vi.mocked(daemonLog.info).mock.calls),
      ).not.toContain('must not appear in logs');
    });

    it('does not log a continuation that was not accepted', async () => {
      const bridge = fakeBridge();
      const daemonLog = fakeDaemonLog();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );

      const res = await request(app)
        .post('/session/s-1/continue')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accepted: false, interruption: 'none' });
      expect(
        vi
          .mocked(daemonLog.info)
          .mock.calls.some(([message]) => message === 'continuation enqueued'),
      ).toBe(false);
    });

    it('maps session continue bridge errors', async () => {
      const bridge = fakeBridge({
        continueSessionImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const daemonLog = fakeDaemonLog();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );

      const res = await request(app)
        .post('/session/missing/continue')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
      expect(
        vi
          .mocked(daemonLog.info)
          .mock.calls.some(([message]) => message === 'continuation enqueued'),
      ).toBe(false);
    });
  });
});

describe('createServeApp session export', () => {
  describe('GET /session/:id/export', () => {
    let previousRuntimeDir: string | undefined;
    let runtimeDir: string;
    let wsDir: string;

    beforeEach(async () => {
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-session-export-'),
      );
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
      wsDir = realpathSync(runtimeDir);
    });

    afterEach(async () => {
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      await fsp.rm(runtimeDir, { recursive: true, force: true });
    });

    async function writeExportSession(
      sessionId: string,
      state: 'active' | 'archived' = 'active',
    ): Promise<void> {
      const chatsDir = path.join(
        new Storage(wsDir).getProjectDir(),
        'chats',
        ...(state === 'archived' ? ['archive'] : []),
      );
      await fsp.mkdir(chatsDir, { recursive: true });
      const records = [
        {
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-05-28T12:00:00.000Z',
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'hello export' }],
          },
          cwd: wsDir,
        },
        {
          uuid: `${sessionId}-assistant-1`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-05-28T12:00:01.000Z',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ text: 'export response' }],
          },
          cwd: wsDir,
          model: 'qwen-test',
        },
      ];
      const body = records.map((record) => JSON.stringify(record)).join('\n');
      await fsp.writeFile(path.join(chatsDir, `${sessionId}.jsonl`), body);
    }

    function createExportApp() {
      return createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: wsDir,
      });
    }

    it('exports HTML by default as an attachment', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid);
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="qwen-code-export-.+\.html"$/,
      );
      expect(res.text).toContain('id="transcript-document"');
      expect(res.text).toContain('hello export');
      expect(res.text).toContain('export response');
    });

    it.each([
      ['md', 'text/markdown', '# Chat Session Export'],
      ['json', 'application/json', '"sessionId":'],
      ['jsonl', 'application/jsonl', '"type":"session_metadata"'],
    ])('exports %s format', async (format, mimeType, marker) => {
      const sid = `55555555-bbbb-cccc-dddd-${format.padEnd(12, '0')}`;
      await writeExportSession(sid);
      // The export label is resolved from the launch environment frozen at
      // createServeApp entry, so the marker-free ambient must be pinned
      // BEFORE the app is built, not after.
      const attributionKeys = [
        'QWEN_CODE_MANAGED_RUNTIME',
        'QWEN_CODE_DESKTOP',
        'QWEN_CODE_SERVE',
      ];
      const saved: Record<string, string | undefined> = {};
      for (const key of attributionKeys) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      try {
        const app = createExportApp();
        const res = await request(app)
          .get(`/session/${sid}/export?format=${format}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain(mimeType);
        expect(res.headers['content-disposition']).toContain(`.${format}"`);
        expect(res.text).toContain(marker);
        expect(res.text).toContain('hello export');
        if (format === 'json') {
          expect(res.body.metadata.channel).toBe('daemon');
        }
      } finally {
        for (const key of attributionKeys) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    });

    it.each([
      ['desktop', { QWEN_CODE_DESKTOP: '1' }],
      ['daemon', {}],
    ])(
      'labels the export channel %s from the daemon launch markers',
      async (channel, markers) => {
        const sid = `55555555-bbbb-cccc-dddd-${channel.padEnd(12, '0')}`;
        await writeExportSession(sid);
        const keys = [
          'QWEN_CODE_MANAGED_RUNTIME',
          'QWEN_CODE_DESKTOP',
          'QWEN_CODE_SERVE',
        ];
        const saved: Record<string, string | undefined> = {};
        for (const key of keys) {
          saved[key] = process.env[key];
          delete process.env[key];
        }
        Object.assign(process.env, markers);
        try {
          // The export label is resolved once per daemon at boot (desktop
          // launcher marker → desktop, else daemon); the hosted-harness
          // label is pinned by the resolveDaemonExportChannel unit cases
          // because its public API is gated by the private managed contract.
          const app = createExportApp();
          const res = await request(app)
            .get(`/session/${sid}/export?format=json`)
            .set('Host', `127.0.0.1:${baseOpts.port}`);
          expect(res.status).toBe(200);
          expect(res.body.metadata.channel).toBe(channel);
        } finally {
          for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
          }
        }
      },
    );

    it('rejects invalid export format', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid);
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export?format=pdf`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_export_format',
        format: 'pdf',
      });
    });

    it('returns 404 for missing sessions', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        sessionId: sid,
      });
    });

    it('returns session_archived for archived sessions', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeee';
      await writeExportSession(sid, 'archived');
      const app = createExportApp();

      const res = await request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_archived',
        sessionId: sid,
      });
    });

    it('reports an archive conflict while a legacy export is in flight', async () => {
      const sid = '55555555-bbbb-cccc-dddd-eeeeeeeeeeef';
      await writeExportSession(sid);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      const originalLoadSession = SessionService.prototype.loadSession;
      const loadSpy = vi
        .spyOn(SessionService.prototype, 'loadSession')
        .mockImplementation(async function (this: SessionService, id) {
          const result = await originalLoadSession.call(this, id);
          if (id === sid) {
            loadStarted();
            await loadReleasedPromise;
          }
          return result;
        });
      const app = createExportApp();
      const exportPromise = request(app)
        .get(`/session/${sid}/export`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);

      try {
        await loadStartedPromise;
        const archive = await request(app)
          .post('/sessions/archive')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [sid] });
        expect(archive.status).toBe(200);
        expect(archive.body).toMatchObject({
          archived: [],
          errors: [
            {
              sessionId: sid,
              error: expect.stringContaining('is being archived or unarchived'),
            },
          ],
        });

        releaseLoad();
        const exported = await exportPromise;
        expect(exported.status).toBe(200);
        expect(exported.text).toContain('hello export');
      } finally {
        releaseLoad();
        loadSpy.mockRestore();
        await Promise.allSettled([exportPromise]);
      }
    });
  });
});
