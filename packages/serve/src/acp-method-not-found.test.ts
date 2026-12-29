/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import {
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { WorkspaceDrainingError } from './acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  acpMethodNotFoundPayload,
  extractAcpMethodNotFoundMethod,
  fallbackOnAcpMethodNotFound,
  isAcpMethodNotFoundError,
  sendBridgeError,
} from './server/error-response.js';
import { createDaemonWorkspaceService } from './workspace-service/index.js';
import { getWorkspaceRuntimeCoordinator } from './workspace-runtime-coordinator.js';
import { AcpDispatcher } from './acp-http/dispatch.js';
import { BtwStreamRequests } from './btw-stream.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
  stopCreatedApps,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';

function wireMethodNotFound(method: string): Record<string, unknown> {
  return {
    code: -32601,
    message: `"Method not found": ${method}`,
    data: { method },
  };
}

function mockRes() {
  let statusCode = 200;
  let body: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    set: vi.fn(),
  } as unknown as Response;
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
}

const HOST = `127.0.0.1:${baseOpts.port}`;
const ORIGIN = `http://${HOST}`;

afterEach(async () => {
  await stopCreatedApps();
});

describe('ACP -32601 error helpers and sendBridgeError', () => {
  it('recognizes plain wire objects, RequestError, and wrapped causes', () => {
    const plain = wireMethodNotFound('qwen/control/session/branch');
    const sdkErr = RequestError.methodNotFound('qwen/control/workspace/reload');
    const wrapped = new Error('outer', { cause: plain });
    const deepWrapped = new Error('dispatch failed', {
      cause: new Error('rejected', { cause: plain }),
    });
    const cyclic = new Error('cycle');
    (cyclic as { cause?: unknown }).cause = cyclic;
    const cyclicObj: Record<string, unknown> = { code: -32603 };
    cyclicObj['cause'] = cyclicObj;

    expect(isAcpMethodNotFoundError(plain)).toBe(true);
    expect(extractAcpMethodNotFoundMethod(plain)).toBe(
      'qwen/control/session/branch',
    );
    expect(isAcpMethodNotFoundError(sdkErr)).toBe(true);
    expect(extractAcpMethodNotFoundMethod(sdkErr)).toBe(
      'qwen/control/workspace/reload',
    );
    expect(isAcpMethodNotFoundError(wrapped)).toBe(true);
    expect(extractAcpMethodNotFoundMethod(wrapped)).toBe(
      'qwen/control/session/branch',
    );
    expect(isAcpMethodNotFoundError(deepWrapped)).toBe(true);
    expect(extractAcpMethodNotFoundMethod(deepWrapped)).toBe(
      'qwen/control/session/branch',
    );
    expect(isAcpMethodNotFoundError(cyclic)).toBe(false);
    expect(isAcpMethodNotFoundError(cyclicObj)).toBe(false);
    expect(
      acpMethodNotFoundPayload({ code: -32601, message: 'Method not found' }),
    ).toEqual({
      code: 'not_implemented',
      errorKind: 'not_implemented',
      error: 'This operation is not supported by the current ACP engine.',
    });
    expect(isAcpMethodNotFoundError({ code: -32603, message: 'boom' })).toBe(
      false,
    );
    expect(isAcpMethodNotFoundError(new Error('boom'))).toBe(false);
    expect(
      isAcpMethodNotFoundError(new WorkspaceDrainingError('/workspace', plain)),
    ).toBe(false);
    expect(
      isAcpMethodNotFoundError(
        new WorkspaceChangePartiallyAppliedError(
          1,
          'reload',
          ['ch-2'],
          undefined,
          plain,
        ),
      ),
    ).toBe(false);

    const drainingRes = mockRes();
    sendBridgeError(
      drainingRes.res,
      new WorkspaceDrainingError('/workspace', plain),
    );
    expect(drainingRes.statusCode).toBe(503);

    const partialRes = mockRes();
    sendBridgeError(
      partialRes.res,
      new WorkspaceChangePartiallyAppliedError(
        1,
        'reload',
        ['ch-2'],
        undefined,
        plain,
      ),
    );
    expect(partialRes.statusCode).toBe(500);
  });

  it('maps -32601 to HTTP 501 with structured not_implemented payload', () => {
    const mock = mockRes();
    sendBridgeError(
      mock.res,
      wireMethodNotFound('qwen/control/session/rewind'),
      {
        route: 'POST /session/:id/rewind',
        sessionId: 's1',
      },
    );

    expect(mock.statusCode).toBe(501);
    expect(mock.body).toEqual({
      error:
        'ACP method "qwen/control/session/rewind" is not supported by this engine.',
      code: 'not_implemented',
      errorKind: 'not_implemented',
      method: 'qwen/control/session/rewind',
    });
  });

  it('keeps non--32601 JSON-RPC errors as HTTP 500', () => {
    const mock = mockRes();
    sendBridgeError(mock.res, { code: -32603, message: 'Internal failure' });

    expect(mock.statusCode).toBe(500);
    expect(mock.body).toMatchObject({
      error: 'Internal failure',
      code: -32603,
    });
  });

  it('fallbackOnAcpMethodNotFound only catches -32601', async () => {
    await expect(
      fallbackOnAcpMethodNotFound(
        async () => {
          throw wireMethodNotFound('qwen/status/session/lsp');
        },
        () => ({ ok: true }),
      ),
    ).resolves.toEqual({ ok: true });

    await expect(
      fallbackOnAcpMethodNotFound(
        async () => {
          throw new Error('real failure');
        },
        () => ({ ok: true }),
      ),
    ).rejects.toThrow('real failure');
  });
});

describe('HTTP routes on ACP -32601', () => {
  it('returns HTTP 501 not_implemented for unported control/mutation routes', async () => {
    const bridge = fakeBridge({
      reloadWorkspaceMcpImpl: async () => {
        throw wireMethodNotFound('qwen/control/workspace/mcp/reload');
      },
      continueSessionImpl: async () => {
        throw wireMethodNotFound('qwen/control/session/continue');
      },
      clearSessionGoalImpl: async () => {
        throw wireMethodNotFound('qwen/control/session/goal/clear');
      },
      generateSessionRecapImpl: async () => {
        throw wireMethodNotFound('qwen/control/session/recap');
      },
      generateSessionBtwImpl: async () => {
        throw wireMethodNotFound('qwen/control/session/btw');
      },
    });
    bridge.branchSession = async () => {
      throw wireMethodNotFound('qwen/control/session/branch');
    };
    bridge.generateWorkspaceAgent = async () => {
      throw wireMethodNotFound('qwen/control/workspace/agents/generate');
    };
    bridge.isWorkspaceMemoryRememberAvailable = async () => {
      throw wireMethodNotFound(
        'qwen/control/workspace/memory/remember/availability',
      );
    };
    bridge.invokeWorkspaceCommand = (async (method: string) => {
      throw wireMethodNotFound(method);
    }) as AcpSessionBridge['invokeWorkspaceCommand'];
    bridge.rewindSession = async () => {
      throw wireMethodNotFound('qwen/control/session/rewind');
    };

    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const created = await request(app)
      .post('/session')
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ cwd: WS_BOUND });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    const checks: Array<{
      path: string;
      body: Record<string, unknown>;
      method: string;
    }> = [
      {
        path: '/workspace/mcp/reload',
        body: {},
        method: 'qwen/control/workspace/mcp/reload',
      },
      {
        path: '/workspace/agents/generate',
        body: { description: 'reviewer' },
        method: 'qwen/control/workspace/agents/generate',
      },
      {
        path: '/workspace/permissions',
        body: { scope: 'workspace', ruleType: 'allow', rules: ['Bash(ls)'] },
        method: 'qwen/permissions/setRules',
      },
      {
        path: '/workspace/memory/remember',
        body: { content: 'remember this' },
        method: 'qwen/control/workspace/memory/remember/availability',
      },
      {
        path: `/session/${sessionId}/branch`,
        body: {},
        method: 'qwen/control/session/branch',
      },
      {
        path: `/session/${sessionId}/continue`,
        body: {},
        method: 'qwen/control/session/continue',
      },
      {
        path: `/session/${sessionId}/goal/clear`,
        body: {},
        method: 'qwen/control/session/goal/clear',
      },
      {
        path: `/session/${sessionId}/recap`,
        body: {},
        method: 'qwen/control/session/recap',
      },
      {
        path: `/session/${sessionId}/btw`,
        body: { question: 'what is this?' },
        method: 'qwen/control/session/btw',
      },
      {
        path: `/session/${sessionId}/rewind`,
        body: { promptId: 'p1' },
        method: 'qwen/control/session/rewind',
      },
    ];

    for (const check of checks) {
      const res = await request(app)
        .post(check.path)
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send(check.body);
      expect({ path: check.path, status: res.status }).toEqual({
        path: check.path,
        status: 501,
      });
      expect(res.body).toMatchObject({
        code: 'not_implemented',
        errorKind: 'not_implemented',
        method: check.method,
      });
    }
  });

  it('degrades read-only session and workspace status routes cleanly to HTTP 200 on -32601', async () => {
    const bridge = fakeBridge({
      workspaceMcpImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp');
      },
      workspaceMcpToolsImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp/tools');
      },
      workspaceMcpResourcesImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp/resources');
      },
      workspaceToolsImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/tools');
      },
      workspaceHooksImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/hooks');
      },
      sessionContextImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/context');
      },
      sessionContextUsageImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/context_usage');
      },
      sessionStatsImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/stats');
      },
      sessionSupportedCommandsImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/supported_commands');
      },
      sessionTasksImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/tasks');
      },
      sessionAgentsImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/agents');
      },
      sessionAgentTraceImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/agent_trace');
      },
      sessionLspImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/lsp');
      },
      sessionResourcesImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/resources');
      },
      sessionSavedWorkflowImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/saved_workflow');
      },
      sessionHooksImpl: async () => {
        throw wireMethodNotFound('qwen/status/session/hooks');
      },
      getSessionGoalImpl: async () => {
        throw wireMethodNotFound('qwen/control/session/goal/get');
      },
    });
    bridge.getSessionSources = async () => {
      throw wireMethodNotFound('qwen/session/sources/list');
    };
    bridge.askSessionModRow = async () => {
      throw wireMethodNotFound('qwen/control/session/mod_row');
    };
    bridge.getMessageGroups = async () => {
      throw wireMethodNotFound('qwen/status/session/message_groups');
    };
    bridge.getRewindSnapshots = async () => {
      throw wireMethodNotFound('qwen/status/session/rewind_snapshots');
    };
    bridge.queryWorkspaceStatus = async (method) => {
      throw wireMethodNotFound(method);
    };
    bridge.getWorkspaceRuntimeLifecycleSnapshot = () => ({
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 7,
      activeWork: false,
    });

    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const created = await request(app)
      .post('/session')
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ cwd: WS_BOUND });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    const get = (p: string) => request(app).get(p).set('Host', HOST);

    const wsMcp = await get('/workspace/mcp');
    expect(wsMcp.status).toBe(200);
    expect(wsMcp.body).toMatchObject({ initialized: false, servers: [] });

    const wsMcpTools = await get('/workspace/mcp/srv/tools');
    expect(wsMcpTools.status).toBe(200);
    expect(wsMcpTools.body).toMatchObject({
      serverName: 'srv',
      initialized: false,
      runtimeEpoch: 7,
      acpChannelLive: false,
      tools: [],
      errors: [{ kind: 'mcp_tools', status: 'not_started' }],
    });

    const wsMcpResources = await get('/workspace/mcp/srv/resources');
    expect(wsMcpResources.status).toBe(200);
    expect(wsMcpResources.body).toMatchObject({
      serverName: 'srv',
      initialized: false,
      runtimeEpoch: 7,
      acpChannelLive: false,
      resources: [],
      errors: [{ kind: 'mcp_resources', status: 'not_started' }],
    });

    const wsTools = await get('/workspace/tools');
    expect(wsTools.status).toBe(200);
    expect(wsTools.body).toMatchObject({ initialized: true, tools: [] });

    const wsHooks = await get('/workspace/hooks');
    expect(wsHooks.status).toBe(200);
    expect(wsHooks.body).toMatchObject({ initialized: false, hooks: [] });

    const wsRuntimeSkills = await get('/workspace/runtime/skills');
    expect(wsRuntimeSkills.status).toBe(200);
    expect(wsRuntimeSkills.body).toMatchObject({
      initialized: false,
      skills: [],
    });

    const ctx = await get(`/session/${sessionId}/context`);
    expect(ctx.status).toBe(200);
    expect(ctx.body).toMatchObject({
      sessionId,
      state: { configOptions: [] },
      unavailable: true,
    });

    const usage = await get(`/session/${sessionId}/context-usage`);
    expect(usage.status).toBe(200);
    expect(usage.body).toMatchObject({
      sessionId,
      unavailable: true,
      usage: { contextWindowSize: 0, totalTokens: 0 },
    });

    const stats = await get(`/session/${sessionId}/stats`);
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({
      sessionId,
      unavailable: true,
      durationMs: 0,
    });

    const commands = await get(`/session/${sessionId}/supported-commands`);
    expect(commands.status).toBe(200);
    expect(commands.body).toMatchObject({
      sessionId,
      availableCommands: [],
      availableSkills: [],
      unavailable: true,
    });

    const tasks = await get(`/session/${sessionId}/tasks`);
    expect(tasks.status).toBe(200);
    expect(tasks.body).toMatchObject({ sessionId, tasks: [] });

    const agents = await get(`/session/${sessionId}/agents`);
    expect(agents.status).toBe(200);
    expect(agents.body).toMatchObject({ sessionId, tasks: [] });

    const trace = await get(`/session/${sessionId}/agent-trace`);
    expect(trace.status).toBe(200);
    expect(trace.body).toMatchObject({
      sessionId,
      nodes: [],
      rootAgentIds: [],
    });

    const lsp = await get(`/session/${sessionId}/lsp`);
    expect(lsp.status).toBe(200);
    expect(lsp.body).toMatchObject({
      sessionId,
      enabled: false,
      statusUnavailable: true,
      servers: [],
    });

    const resources = await get(`/session/${sessionId}/resources`);
    expect(resources.status).toBe(200);
    expect(resources.body).toMatchObject({
      sessionId,
      skills: { initialized: false, skills: [] },
      mcp: { initialized: false, servers: [] },
    });

    const hooks = await get(`/session/${sessionId}/hooks`);
    expect(hooks.status).toBe(200);
    expect(hooks.body).toMatchObject({ sessionId, disabled: false, hooks: [] });

    const savedWorkflow = await get(
      `/session/${sessionId}/saved-workflows/demo`,
    );
    expect(savedWorkflow.status).toBe(200);
    expect(savedWorkflow.body).toEqual({
      v: 1,
      sessionId,
      name: 'demo',
      workflow: null,
    });

    const sources = await get(`/session/${sessionId}/sources`);
    expect(sources.status).toBe(200);
    expect(sources.body).toEqual({ revision: 0, sources: [] });

    const goal = await get(`/session/${sessionId}/goal`);
    expect(goal.status).toBe(200);
    expect(goal.body).toEqual({
      snapshot: { v: 2, goal: null, activity: 'idle' },
      readOnly: true,
    });

    const goals = await get('/goals');
    expect(goals.status).toBe(200);
    expect(goals.body).toEqual({ v: 1, goals: [], droppedCount: 0 });

    const groups = await get(`/session/${sessionId}/message-groups`);
    expect(groups.status).toBe(200);
    expect(groups.body).toEqual({ snapshot: '', groups: [] });

    const rewindSnapshots = await get(`/session/${sessionId}/rewind/snapshots`);
    expect(rewindSnapshots.status).toBe(200);
    expect(rewindSnapshots.body).toEqual({ snapshots: [] });

    const modRow = await request(app)
      .post(`/session/${sessionId}/mod-row`)
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ component: 'AssistantMessage', props: {} });
    expect(modRow.status).toBe(200);
    expect(modRow.body).toEqual({ status: 'unhooked' });
  });

  it('keeps legacy 0.x status payloads unchanged when child implements methods', async () => {
    const bridge = fakeBridge({
      sessionLspImpl: async (sessionId) => ({
        v: 1,
        sessionId,
        workspaceCwd: WS_BOUND,
        enabled: true,
        configuredServers: 1,
        readyServers: 1,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [{ name: 'ts', status: 'READY', languages: ['typescript'] }],
      }),
    });
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const created = await request(app)
      .post('/session')
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ cwd: WS_BOUND });
    const sessionId = created.body.sessionId as string;

    const lsp = await request(app)
      .get(`/session/${sessionId}/lsp`)
      .set('Host', HOST);
    expect(lsp.status).toBe(200);
    expect(lsp.body).toMatchObject({
      enabled: true,
      readyServers: 1,
      servers: [{ name: 'ts', status: 'READY' }],
    });
  });
});

describe('WorkspaceService and WorkspaceRuntimeCoordinator on -32601', () => {
  it('returns idle preflight, hooks, providers, and extensions without bogus error entries', async () => {
    const service = createDaemonWorkspaceService({
      boundWorkspace: WS_BOUND,
      isWorkspaceTrusted: () => true,
      contextFilename: 'QWEN.md',
      isChannelLive: () => true,
      persistDisabledTools: vi.fn(),
      persistDisabledSkills: vi.fn(),
      persistDisabledSkillsBatch: vi.fn(),
      queryWorkspaceStatus: async (method) => {
        throw wireMethodNotFound(method);
      },
      invokeWorkspaceCommand: (async (method: string) => {
        throw wireMethodNotFound(method);
      }) as AcpSessionBridge['invokeWorkspaceCommand'],
      publishWorkspaceEvent: () => {},
    });

    const ctx = { route: 'test', workspaceCwd: WS_BOUND };
    const preflight = await service.getWorkspacePreflightStatus(ctx);
    expect(preflight.errors).toBeUndefined();
    expect(preflight.cells.every((c) => c.status === 'not_started')).toBe(true);

    const hooks = await service.getWorkspaceHooksStatus(ctx);
    expect(hooks.initialized).toBe(false);
    expect(hooks.hooks).toEqual([]);

    const providers = await service.getWorkspaceProvidersStatus(ctx);
    expect(providers.initialized).toBe(false);
    expect(providers.providers).toEqual([]);

    const extensions = await service.getWorkspaceExtensionsStatus(ctx);
    expect(extensions.initialized).toBe(false);
    expect(extensions.extensions).toEqual([]);

    const reloaded = await service.reload(ctx);
    expect(reloaded.childReloaded).toBe(false);
    expect(reloaded.childError).toBe(
      acpMethodNotFoundPayload(
        wireMethodNotFound('qwen/control/workspace/reload'),
      ).error,
    );
  });

  it('records structured not_implemented capability errors instead of [object Object]', async () => {
    let snapshot = {
      state: 'cold' as 'cold' | 'idle',
      runtimeLive: false,
      runtimeEpoch: 0,
      activeWork: false,
    };
    const runtime = {
      workspaceCwd: '/workspace',
      bridge: {
        sessionCount: 0,
        preheat: vi.fn(async () => {
          snapshot = {
            state: 'idle',
            runtimeLive: true,
            runtimeEpoch: 1,
            activeWork: false,
          };
        }),
        getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
      } as unknown as AcpSessionBridge,
      workspaceService: {
        invalidateWorkspaceSkillsStatus: vi.fn(),
        getWorkspaceSkillsRuntimeStatus: vi.fn(async () => {
          throw wireMethodNotFound('qwen/status/workspace/skills');
        }),
        getWorkspaceMcpStatus: vi.fn(async () => {
          throw wireMethodNotFound('qwen/status/workspace/mcp');
        }),
      },
    } as unknown as WorkspaceRuntime;

    const coordinator = getWorkspaceRuntimeCoordinator(runtime);
    const status = await coordinator.ensure();
    expect(status.capabilities?.mcp).toMatchObject({
      state: 'error',
      error: {
        code: 'not_implemented',
        message: acpMethodNotFoundPayload(
          wireMethodNotFound('qwen/status/workspace/mcp'),
        ).error,
      },
    });
    expect(status.capabilities?.skills).toMatchObject({
      state: 'error',
      error: {
        code: 'not_implemented',
        message: acpMethodNotFoundPayload(
          wireMethodNotFound('qwen/status/workspace/skills'),
        ).error,
      },
    });
  });
});

describe('AcpDispatcher on ACP -32601', () => {
  it('preserves JSON-RPC -32601 and httpStatus 501 for generic and memory ext methods', async () => {
    type Deps = ConstructorParameters<typeof AcpDispatcher>;
    const dispatcher = new AcpDispatcher(
      {
        getSessionLspStatus: async () => {
          throw wireMethodNotFound('qwen/status/session/lsp');
        },
        isWorkspaceMemoryRememberAvailable: async () => {
          throw wireMethodNotFound(
            'qwen/control/workspace/memory/remember/availability',
          );
        },
      } as unknown as Deps[0],
      '/workspace',
      () => ({}),
      {} as Deps[3],
      {} as Deps[4],
      {} as Deps[5],
    );

    const lspSend = vi.fn();
    await dispatcher.handle(
      {
        sendConn: lspSend,
        clientId: 'c1',
        ownsSession: () => true,
      } as unknown as Parameters<AcpDispatcher['handle']>[0],
      {
        jsonrpc: '2.0',
        id: 1,
        method: '_qwen/session/lsp',
        params: { sessionId: 's1' },
      },
    );
    expect(lspSend).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: -32601,
          data: expect.objectContaining({
            errorKind: 'not_implemented',
            httpStatus: 501,
            method: 'qwen/status/session/lsp',
          }),
        }),
      }),
    );

    const dreamSend = vi.fn();
    await dispatcher.handle(
      { sendConn: dreamSend, clientId: 'c1' } as unknown as Parameters<
        AcpDispatcher['handle']
      >[0],
      {
        jsonrpc: '2.0',
        id: 2,
        method: '_qwen/workspace/memory/dream',
        params: {},
      },
    );
    expect(dreamSend).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: -32601,
          data: expect.objectContaining({
            errorKind: 'not_implemented',
            httpStatus: 501,
            method: 'qwen/control/workspace/memory/remember/availability',
          }),
        }),
      }),
    );
  });
});

describe('BtwStreamRequests and live transcript flush on -32601', () => {
  it('emits code not_implemented on side-question stream -32601 errors', async () => {
    const bridge = fakeBridge();
    bridge.generateSessionBtwStream = async function* () {
      throw wireMethodNotFound('qwen/control/session/btw');
      yield { type: 'done' } as never;
    };

    const requests = new BtwStreamRequests();
    const stream = requests.open(
      bridge,
      's1',
      undefined,
      'req-1',
      'what is this?',
      false,
    );
    const controller = new AbortController();
    const snapshots = [];
    for await (const snapshot of stream.subscribe(controller.signal)) {
      snapshots.push(snapshot);
    }

    expect(snapshots.at(-1)).toEqual({
      type: 'error',
      requestId: 'req-1',
      code: 'not_implemented',
      message:
        'ACP method "qwen/control/session/btw" is not supported by this engine.',
    });
  });

  it('ignores -32601 from flushSessionTranscript on GET /session/:id/transcript', async () => {
    const wsDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-transcript-')),
    );
    const sid = '11111111-2222-3333-4444-555555555555';
    try {
      const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
      await fs.mkdir(chatsDir, { recursive: true });
      await fs.writeFile(
        path.join(chatsDir, `${sid}.jsonl`),
        JSON.stringify({
          uuid: `${sid}-user-1`,
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-05-28T12:00:00.000Z',
          type: 'user',
          cwd: wsDir,
          version: '1.0.0',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }) + '\n',
      );
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-05-28T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        }),
        flushSessionTranscriptImpl: async () => {
          throw wireMethodNotFound('qwen/control/session/transcript/flush');
        },
      });
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });

      const transcript = await request(app)
        .get(`/session/${sid}/transcript?direction=backward`)
        .set('Host', HOST);
      expect(transcript.status).toBe(200);
      expect(bridge.flushSessionTranscriptCalls).toContain(sid);
    } finally {
      await fs.rm(wsDir, { recursive: true, force: true });
    }
  });

  it('reports requiresRestart: true when a sibling workspace returns -32601 on user-scope experimental.sessionWorkflow', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-sibling-wf-')),
    );
    const primaryDir = path.join(root, 'primary');
    const siblingDir = path.join(root, 'sibling');
    const qwenHome = path.join(root, '.qwen');
    await fs.mkdir(primaryDir, { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.mkdir(qwenHome, { recursive: true });
    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const primaryBridge = fakeBridge();
      const siblingBridge = fakeBridge();
      let primaryThrowsIdle = false;
      let siblingUnsupported = true;
      primaryBridge.invokeWorkspaceCommand = vi.fn(async () => {
        if (primaryThrowsIdle) throw new SessionNotFoundError('idle');
        return {};
      }) as AcpSessionBridge['invokeWorkspaceCommand'];
      siblingBridge.invokeWorkspaceCommand = vi.fn(async (method: string) => {
        if (siblingUnsupported) throw wireMethodNotFound(method);
        return {};
      }) as AcpSessionBridge['invokeWorkspaceCommand'];

      const primaryRuntime = {
        workspaceId: 'primary',
        workspaceCwd: primaryDir,
        sessionRuntimeBaseDir: path.join(root, 'primary-rt'),
        primary: true,
        trusted: true,
        bridge: primaryBridge,
        routeFileSystemFactory: {},
        generationGuard: createWorkspaceGenerationGuard(),
      } as unknown as WorkspaceRuntime;
      const siblingRuntime = {
        workspaceId: 'sibling',
        workspaceCwd: siblingDir,
        sessionRuntimeBaseDir: path.join(root, 'sibling-rt'),
        primary: false,
        trusted: true,
        bridge: siblingBridge,
        routeFileSystemFactory: {},
        generationGuard: createWorkspaceGenerationGuard(),
      } as unknown as WorkspaceRuntime;
      const workspaceRegistry = createWorkspaceRegistry([primaryRuntime]);
      workspaceRegistry.add(siblingRuntime);

      const app = createServeApp(
        { ...baseOpts, workspace: primaryDir },
        undefined,
        {
          bridge: primaryBridge,
          primaryWorkspaceTrusted: true,
          workspaceRegistry,
          persistSetting: vi.fn(async () => {}),
        },
      );

      // Primary succeeds, sibling returns -32601 -> HTTP 200 with requiresRestart: true.
      const res1 = await request(app)
        .post('/workspace/settings')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({
          scope: 'user',
          key: 'experimental.sessionWorkflow',
          value: true,
        });
      expect(res1.status).toBe(200);
      expect(res1.body.requiresRestart).toBe(true);

      // Primary idle (SessionNotFoundError), sibling returns -32601 -> still requiresRestart: true.
      primaryThrowsIdle = true;
      const res2 = await request(app)
        .post('/workspace/settings')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({
          scope: 'user',
          key: 'experimental.sessionWorkflow',
          value: false,
        });
      expect(res2.status).toBe(200);
      expect(res2.body.requiresRestart).toBe(true);

      // Both primary and sibling succeed -> requiresRestart: false.
      primaryThrowsIdle = false;
      siblingUnsupported = false;
      const res3 = await request(app)
        .post('/workspace/settings')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({
          scope: 'user',
          key: 'experimental.sessionWorkflow',
          value: true,
        });
      expect(res3.status).toBe(200);
      expect(res3.body.requiresRestart).toBe(false);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
