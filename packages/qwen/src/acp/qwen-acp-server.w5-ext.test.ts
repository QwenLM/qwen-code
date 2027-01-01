/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { PRIVATE_PARENT_CAPABILITY_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  MCP_APP_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { proxiedFetchMock } = vi.hoisted(() => ({
  proxiedFetchMock: vi.fn(
    async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
      _options?: { proxyUrl?: string },
    ) => new Response('{}', { status: 200 }),
  ),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    proxiedFetch: proxiedFetchMock,
  };
});

import {
  RUM_USAGE_STATS_URL,
  USER_FEEDBACK_RATING,
} from './ext/session-feedback.js';
import { QwenAcpServer, type QwenAcpServerOptions } from './qwen-acp-server.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';
const PARENT_SECRET = 'test-parent-secret';

const createdServers: QwenAcpServer[] = [];
const tempDirs: string[] = [];

async function makeSandbox() {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-w5-')),
  );
  tempDirs.push(root);
  const home = path.join(root, 'home');
  const qwenHome = path.join(home, '.qwen');
  const project = path.join(root, 'project');
  await Promise.all(
    [home, qwenHome, project, path.join(project, '.qwen')].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubEnv('QWEN_TELEMETRY_DISABLED', '0');
  vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', '1');
  vi.stubEnv('NO_PROXY', '');
  vi.stubEnv('no_proxy', '');
  vi.stubEnv('HTTPS_PROXY', '');
  vi.stubEnv('https_proxy', '');
  vi.stubEnv('HTTP_PROXY', '');
  vi.stubEnv('http_proxy', '');
  return { root, home, qwenHome, project };
}

function setup(
  project: string,
  options: Partial<QwenAcpServerOptions> = {},
  proxyUrl?: string,
) {
  const live = new Set<string>([SESSION_ID]);
  const observers: Array<(event: Record<string, unknown>) => void> = [];
  const callMcpTool = vi.fn(async () => ({
    ok: true,
    response: { content: [{ type: 'text', text: 'result' }] },
  }));
  const mcpManager = {
    getResources: () => [{ serverName: 'tableau', uri: 'ui://app/dashboard' }],
    getAllDiscoveredMcpTools: () => [
      {
        serverName: 'tableau',
        toolName: 'query',
        qualifiedName: 'mcp__tableau__query',
        tool: {
          _meta: {
            ui: { visibility: ['app'], resourceUri: 'ui://app/dashboard' },
          },
        },
      },
    ],
  };
  const sessionConfig = {
    getModel: () => 'qwen3-coder-plus',
    getPermissionMode: () => 'default',
    isPlanMode: () => true,
    getCliVersion: () => '0.32.0',
    getUsageStatisticsEnabled: () => true,
    getProxy: () => proxyUrl,
    getWorkingDir: () => project,
    getTargetDir: () => project,
    getSessionArtifactProjectRoot: () => project,
    getSessionMcpManager: () => mcpManager,
  };
  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn((fn: (event: Record<string, unknown>) => void) => {
      observers.push(fn);
      return () => {};
    }),
    isLive: (id: string) => live.has(id),
    getActiveSessionIds: () => [...live],
    get: (id: string) =>
      live.has(id)
        ? {
            requireConfig: () => sessionConfig,
            getSessionMcpManager: () => mcpManager,
          }
        : undefined,
    callMcpTool,
    close: vi.fn(async (id: string) => void live.delete(id)),
    requireSession: () => ({ persistSessionCheckpoint: vi.fn(async () => {}) }),
    shutdown: vi.fn(async () => {}),
  };

  const server = new QwenAcpServer(
    {
      argv: {},
      connection: {
        extNotification: vi.fn(async () => {}),
        sessionUpdate: vi.fn(async () => {}),
      },
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    {
      parentCapability: PARENT_SECRET,
      toolGuardInstalled: false,
      primaryDirectory: project,
      ...options,
    },
  );
  vi.spyOn(
    server as unknown as { getCallContext(id: string): unknown },
    'getCallContext',
  ).mockReturnValue({
    signal: new AbortController().signal,
    host: {},
  });
  createdServers.push(server);

  return {
    server,
    live,
    callMcpTool,
    emitManagerEvent: (event: Record<string, unknown>) => {
      for (const observer of observers) observer(event);
    },
    acceptParent: async () => {
      await server.initialize({
        protocolVersion: 1,
        clientCapabilities: {},
        _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: PARENT_SECRET },
      });
    },
  };
}

afterEach(async () => {
  while (createdServers.length > 0) await createdServers.pop()?.dispose();
  proxiedFetchMock.mockClear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('QwenAcpServer W5-2 mcp-app and session feedback ext methods', () => {
  it('wires qwen/session/mcp-app/call and qwen/session/mcp-app/cancel to ThreadManager.callMcpTool', async () => {
    const { project } = await makeSandbox();
    const { server, callMcpTool, acceptParent } = setup(project);
    await acceptParent();

    const result = await server.extMethod(MCP_APP_METHODS.call, {
      sessionId: SESSION_ID,
      callId: 'mcp-app-100',
      serverName: 'tableau',
      resourceUri: 'ui://app/dashboard',
      name: 'query',
      arguments: { limit: 10 },
    });
    expect(result).toEqual({ content: [{ type: 'text', text: 'result' }] });
    expect(callMcpTool).toHaveBeenCalledTimes(1);
    const [ctx, sessionId, payload] = callMcpTool.mock.calls[0]!;
    expect(sessionId).toBe(SESSION_ID);
    expect(payload).toEqual({
      serverName: 'tableau',
      toolName: 'query',
      arguments: { limit: 10 },
    });
    expect((ctx as { signal: AbortSignal }).signal).toBeInstanceOf(AbortSignal);

    // In-flight cancel aborts the signal passed to ThreadManager.callMcpTool.
    let inFlightSignal: AbortSignal | undefined;
    callMcpTool.mockImplementationOnce(
      async (callCtx: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inFlightSignal = callCtx.signal;
          callCtx.signal.addEventListener(
            'abort',
            () => reject(callCtx.signal.reason),
            { once: true },
          );
        }),
    );

    const pending = server.extMethod(MCP_APP_METHODS.call, {
      sessionId: SESSION_ID,
      callId: 'mcp-app-101',
      serverName: 'tableau',
      resourceUri: 'ui://app/dashboard',
      name: 'query',
      arguments: {},
    });
    await vi.waitFor(() => expect(inFlightSignal).toBeDefined());

    await expect(
      server.extMethod(MCP_APP_METHODS.cancel, {
        sessionId: SESSION_ID,
        callId: 'mcp-app-101',
      }),
    ).resolves.toEqual({});
    expect(inFlightSignal!.aborted).toBe(true);
    await expect(pending).rejects.toThrow();
  });

  it('aborts in-flight mcp-app calls when the session closes', async () => {
    const { project } = await makeSandbox();
    const { server, live, callMcpTool, emitManagerEvent, acceptParent } =
      setup(project);
    await acceptParent();

    let inFlightSignal: AbortSignal | undefined;
    callMcpTool.mockImplementationOnce(
      async (callCtx: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inFlightSignal = callCtx.signal;
          callCtx.signal.addEventListener(
            'abort',
            () => reject(callCtx.signal.reason),
            { once: true },
          );
        }),
    );

    const pending = server.extMethod(MCP_APP_METHODS.call, {
      sessionId: SESSION_ID,
      callId: 'mcp-app-close',
      serverName: 'tableau',
      resourceUri: 'ui://app/dashboard',
      name: 'query',
      arguments: {},
    });
    await vi.waitFor(() => expect(inFlightSignal).toBeDefined());

    live.delete(SESSION_ID);
    emitManagerEvent({ type: 'sessionClosed', sessionId: SESSION_ID });
    expect(inFlightSignal!.aborted).toBe(true);
    await expect(pending).rejects.toThrow();
  });

  it('aborts in-flight mcp-app calls when the server is disposed', async () => {
    const { project } = await makeSandbox();
    const { server, callMcpTool, acceptParent } = setup(project);
    await acceptParent();

    let inFlightSignal: AbortSignal | undefined;
    callMcpTool.mockImplementationOnce(
      async (callCtx: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inFlightSignal = callCtx.signal;
          callCtx.signal.addEventListener(
            'abort',
            () => reject(callCtx.signal.reason),
            { once: true },
          );
        }),
    );

    const pending = server.extMethod(MCP_APP_METHODS.call, {
      sessionId: SESSION_ID,
      callId: 'mcp-app-dispose',
      serverName: 'tableau',
      resourceUri: 'ui://app/dashboard',
      name: 'query',
      arguments: {},
    });
    await vi.waitFor(() => expect(inFlightSignal).toBeDefined());

    await server.dispose();
    expect(inFlightSignal!.aborted).toBe(true);
    await expect(pending).rejects.toThrow();
  });

  it('aborts in-flight mcp-app calls immediately on sessionClose and maps missing callContext to invalidParams', async () => {
    const { project } = await makeSandbox();
    const { server, callMcpTool, acceptParent } = setup(project);
    await acceptParent();

    let inFlightSignal: AbortSignal | undefined;
    callMcpTool.mockImplementationOnce(
      async (callCtx: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inFlightSignal = callCtx.signal;
          callCtx.signal.addEventListener(
            'abort',
            () => reject(callCtx.signal.reason),
            { once: true },
          );
        }),
    );

    const pending = server.extMethod(MCP_APP_METHODS.call, {
      sessionId: SESSION_ID,
      callId: 'mcp-app-close-control',
      serverName: 'tableau',
      resourceUri: 'ui://app/dashboard',
      name: 'query',
      arguments: {},
    });
    await vi.waitFor(() => expect(inFlightSignal).toBeDefined());

    let abortedBeforeCloseFinished = false;
    vi.spyOn(server, 'closeSession').mockImplementationOnce(async () => {
      abortedBeforeCloseFinished = inFlightSignal?.aborted === true;
    });

    await expect(
      server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: SESSION_ID,
      }),
    ).resolves.toMatchObject({ closed: true });
    expect(abortedBeforeCloseFinished).toBe(true);
    await expect(pending).rejects.toThrow();

    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockImplementation(() => {
      throw new Error(`Session not found: ${SESSION_ID}`);
    });
    await expect(
      server.extMethod(MCP_APP_METHODS.call, {
        sessionId: SESSION_ID,
        callId: 'mcp-app-missing-ctx',
        serverName: 'tableau',
        resourceUri: 'ui://app/dashboard',
        name: 'query',
        arguments: {},
      }),
    ).rejects.toMatchObject({
      code: RequestError.invalidParams().code,
      message: expect.stringContaining(`Session not found: ${SESSION_ID}`),
    });
  });

  it('wires qwen/control/session/feedback, honoring ui.enableUserFeedback, proxy config, and posting RUM telemetry', async () => {
    const { project, qwenHome } = await makeSandbox();
    const postedCalls: Array<{ body: string; proxyUrl?: string }> = [];
    proxiedFetchMock.mockImplementation(async (input, init, options) => {
      expect(input).toBe(RUM_USAGE_STATS_URL);
      expect(init?.method).toBe('POST');
      postedCalls.push({
        body: String(init?.body ?? ''),
        proxyUrl: options?.proxyUrl,
      });
      return new Response('{}', { status: 200 });
    });

    const { server } = setup(
      project,
      { parentCapability: undefined },
      'http://127.0.0.1:3128',
    );

    const recorded = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionFeedback,
      { sessionId: SESSION_ID, promptId: 'prompt-w5', rating: 'up' },
    );
    expect(recorded).toEqual({ recorded: true });
    await vi.waitFor(() => expect(postedCalls).toHaveLength(1));

    expect(postedCalls[0]!.proxyUrl).toBe('http://127.0.0.1:3128');
    const payload = JSON.parse(postedCalls[0]!.body) as {
      events: Array<{ name: string; properties: Record<string, unknown> }>;
    };
    expect(payload.events[0]).toMatchObject({
      name: 'user_feedback',
      properties: {
        session_id: SESSION_ID,
        prompt_id: 'prompt-w5',
        rating: USER_FEEDBACK_RATING.GOOD,
        model: 'qwen3-coder-plus',
        approval_mode: 'plan',
      },
    });

    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ ui: { enableUserFeedback: false } }),
    );
    proxiedFetchMock.mockClear();

    const suppressed = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionFeedback,
      { sessionId: SESSION_ID, promptId: 'prompt-w5-off', rating: 'down' },
    );
    expect(suppressed).toEqual({ recorded: false });
    await Promise.resolve();
    expect(proxiedFetchMock).not.toHaveBeenCalled();
  });
});
