/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { promises as fsp } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { type AcpHttpHandle, mountAcpHttp } from './index.js';
import { DeviceFlowRegistry } from '../auth/device-flow.js';
import { CdpTunnelRegistry } from '../cdp-tunnel/cdp-tunnel-registry.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
  type WorkspaceRuntimeEnvMetadata,
} from '../workspace-registry.js';
import { ClientMcpSenderRegistry } from './client-mcp-sender-registry.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { resolveSseAdmissionCaps } from '../daemon-status.js';
import { countSseStream, getSseOccupancy } from '../sse-occupancy.js';

const setupGithubMock = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));
vi.mock(
  '@qwen-code/serve/support/services/setup-github.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/services/setup-github.js')
    >()),
    setupGithub: setupGithubMock,
  }),
);

const PARENT_ENV: WorkspaceRuntimeEnvMetadata = {
  mode: 'parent-process',
  overlayKeys: [],
};

function makeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(
      async (req: { workspaceCwd: string; sessionId?: string }) => ({
        sessionId:
          req.sessionId ??
          (req.workspaceCwd === '/ws-b'
            ? 'secondary-session'
            : 'primary-session'),
        workspaceCwd: req.workspaceCwd,
        attached: false,
        clientId:
          req.workspaceCwd === '/ws-b' ? 'secondary-client' : 'primary-client',
      }),
    ),
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => {}),
    getSessionCatalogVersion: vi.fn(() => ({
      generation: 'wq-acp-fake-catalog-generation',
      revision: 0,
    })),
    markSessionCatalogChanged: vi.fn(),
    executeShellCommand: vi.fn(async () => ({
      exitCode: 0,
      output: 'ok',
      aborted: false,
      timedOut: false,
    })),
    isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
    runWorkspaceMemoryRemember: vi.fn(async () => ({
      filesTouched: [],
      touchedScopes: [],
    })),
    runWorkspaceMemoryForget: vi.fn(async () => ({
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    })),
    publishWorkspaceEvent: vi.fn(),
  } as unknown as HttpAcpBridge;
}

function makeRuntime(input: {
  id: string;
  cwd: string;
  primary: boolean;
  trusted: boolean;
  bridge: HttpAcpBridge;
  sessionRuntimeBaseDir?: string;
  env?: WorkspaceRuntimeEnvMetadata;
  provenance?: WorkspaceRuntime['provenance'];
}): WorkspaceRuntime {
  return {
    workspaceId: input.id,
    workspaceCwd: input.cwd,
    sessionRuntimeBaseDir:
      input.sessionRuntimeBaseDir ?? Storage.getRuntimeBaseDir(),
    primary: input.primary,
    trusted: input.trusted,
    env: input.env ?? PARENT_ENV,
    bridge: input.bridge,
    workspaceService: {} as unknown as DaemonWorkspaceService,
    routeFileSystemFactory: {
      assertCanWrite: () => {},
      forRequest: () => ({}),
    } as unknown as WorkspaceFileSystemFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    ...(input.provenance ? { provenance: input.provenance } : {}),
  };
}

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
});

async function writeStoredSession(
  sessionId: string,
  cwd: string,
  metadata: {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } = {},
) {
  const chatsDir = path.join(new Storage(cwd).getProjectDir(), 'chats');
  await fsp.mkdir(chatsDir, { recursive: true });
  const records: unknown[] = [
    {
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'secondary session' }] },
      cwd,
    },
  ];
  if (metadata.parentSessionId) {
    records.push({
      uuid: `${sessionId}-parent-1`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId: metadata.parentSessionId },
      cwd,
    });
  }
  if (metadata.sourceType) {
    records.push({
      uuid: `${sessionId}-source-1`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType: metadata.sourceType,
        ...(metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
      },
      cwd,
    });
  }
  await fsp.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

describe('workspace-qualified ACP (/workspaces/:workspace/acp)', () => {
  let server: Server;
  let base: string;
  let port: number;
  let handle: AcpHttpHandle | undefined;
  let deviceFlowRegistry: DeviceFlowRegistry | undefined;
  let cdpRegistry: CdpTunnelRegistry;
  let checkRate: ReturnType<typeof vi.fn>;
  let primaryBridge: HttpAcpBridge;
  let secondaryBridge: HttpAcpBridge;
  let workspaceRegistry: ReturnType<typeof createWorkspaceRegistry>;
  let secondaryRuntime: WorkspaceRuntime;
  let workspaceVoiceConnection: ReturnType<typeof vi.fn>;
  let materializeLiveConversationDirectory: ReturnType<typeof vi.fn>;
  let activeLiveSessionIds: Set<string>;
  let runtimeDir: string;
  let previousRuntimeDir: string | undefined;

  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workspace-qualified-acp-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    setupGithubMock.mockReset();
    setupGithubMock.mockImplementation(async ({ cwd }: { cwd: string }) => ({
      kind: 'github_setup',
      workspaceCwd: cwd,
      gitRepoRoot: cwd,
      releaseTag: 'v1.2.3',
      readmeUrl: 'https://example.test/readme',
      workflows: [],
      gitignore: { path: '.gitignore', status: 'unchanged' },
      warnings: [],
    }));
    primaryBridge = makeBridge();
    secondaryBridge = makeBridge();
    const untrustedBridge = makeBridge();

    secondaryRuntime = makeRuntime({
      id: 'secondary-id',
      cwd: '/ws-b',
      primary: false,
      trusted: true,
      bridge: secondaryBridge,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['HTTPS_PROXY'],
        effectiveEnv: {
          HTTPS_PROXY: 'http://secondary-proxy.example:8080',
        },
      },
    });
    workspaceRegistry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
        env: PARENT_ENV,
      }),
      secondaryRuntime,
      makeRuntime({
        id: 'untrusted-id',
        cwd: '/ws-c',
        primary: false,
        trusted: false,
        bridge: untrustedBridge,
      }),
    ]);

    deviceFlowRegistry = new DeviceFlowRegistry({
      events: { publish: () => {} },
      resolveProvider: () => undefined,
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
    });
    cdpRegistry = new CdpTunnelRegistry();
    checkRate = vi.fn().mockReturnValue(true);
    workspaceVoiceConnection = vi.fn(
      (runtime: WorkspaceRuntime, ws: WebSocket) => {
        ws.send(JSON.stringify({ workspaceCwd: runtime.workspaceCwd }));
        ws.close(1000, 'done');
      },
    );
    materializeLiveConversationDirectory = vi.fn(
      async (sessionId: string) => `/live-root/conversation-${sessionId}`,
    );
    activeLiveSessionIds = new Set();

    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    handle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      fsFactory: workspaceRegistry.primary.routeFileSystemFactory,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () =>
          workspaceRegistry.listManaged().map((runtime) => runtime.bridge),
        getPersistenceTargets: () =>
          workspaceRegistry.listManaged().map((runtime) => ({
            workspaceCwd: runtime.workspaceCwd,
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          workspaceRegistry
            .listEntries()
            .find((entry) => entry.current?.runtime.bridge === bridge)
            ?.workspaceId,
      }),
      daemonEnv: {
        ...process.env,
        HTTPS_PROXY: 'http://primary-proxy.example:8080',
      },
      workspaceRegistry,
      extraWsRoutes: [
        {
          path: '/test-extra',
          bypassPrimaryDrain: true,
          onConnection: (ws) => {
            ws.send('extra-ready');
            ws.close(1000, 'done');
          },
        },
        { path: '/test-primary-extra', onConnection: () => {} },
      ],
      deviceFlowRegistry,
      cdpTunnelOverWs: true,
      cdpTunnelRegistry: cdpRegistry,
      checkRate,
      sessionShellCommandEnabled: true,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      workspaceVoiceConnection,
      liveSessionIsolation: {
        materializeConversationDirectory: materializeLiveConversationDirectory,
        isSessionActive: (sessionId: string) =>
          activeLiveSessionIds.has(sessionId),
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        handle?.attachServer(server);
        resolve();
      });
    });
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    handle?.dispose();
    deviceFlowRegistry?.dispose();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fsp.rm(runtimeDir, { recursive: true, force: true });
  });

  async function postInitialize(pathname: string): Promise<Response> {
    return fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: INITIALIZE,
    });
  }

  async function postMessage(
    pathname: string,
    connectionId: string,
    id: number,
  ): Promise<Response> {
    return fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connectionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'unknown/mutation',
      }),
    });
  }

  async function sendWsRequest(
    pathname: string,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            ws.send(JSON.stringify(request));
            return;
          }
          if (message['id'] === request['id']) {
            ws.close();
            resolve(message);
          }
        } catch (err) {
          ws.terminate();
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
  }

  async function sendWsRequests(
    pathname: string,
    requests: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> {
    return new Promise((resolve, reject) => {
      const responses: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            ws.send(JSON.stringify(requests[0]));
            return;
          }
          const request = requests[responses.length];
          if (message['id'] !== request?.['id']) return;
          responses.push(message);
          if (responses.length === requests.length) {
            ws.close();
            resolve(responses);
            return;
          }
          ws.send(JSON.stringify(requests[responses.length]));
        } catch (err) {
          ws.terminate();
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
  }

  async function initializeWs(pathname: string): Promise<{
    result?: {
      protocolVersion?: number;
      agentCapabilities?: {
        _meta?: { qwen?: { workspaceCwd?: string } };
      };
    };
    error?: {
      data?: { code?: string; workspaceCwd?: string };
    };
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          resolve(JSON.parse(data.toString()));
        } catch (err) {
          reject(err as Error);
        } finally {
          ws.close();
        }
      });
      ws.on('error', reject);
    });
  }

  it('routes initialize to a trusted secondary workspace by id', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(200);
    expect(res.headers.get('acp-connection-id')).toBeTruthy();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        '/workspaces/secondary-id/acp connection established',
      ),
    );
  });

  it('uses daemon env for parent-process setup-github without leaking into overlays', async () => {
    const secondary = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    expect(secondary['result']).toMatchObject({ workspaceCwd: '/ws-b' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: '/ws-b',
        proxy: 'http://secondary-proxy.example:8080',
      }),
    );

    const primary = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    expect(primary['result']).toMatchObject({ workspaceCwd: '/ws' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: '/ws',
        proxy: 'http://primary-proxy.example:8080',
      }),
    );
  });

  it('keeps empty runtime overlays isolated from daemon env', async () => {
    workspaceRegistry.add(
      makeRuntime({
        id: 'empty-overlay-id',
        cwd: '/ws-empty',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
        env: { mode: 'runtime-overlay', overlayKeys: [] },
      }),
    );

    const response = await sendWsRequest('/workspaces/empty-overlay-id/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });

    expect(response['result']).toMatchObject({ workspaceCwd: '/ws-empty' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/ws-empty', proxy: undefined }),
    );
  });

  it('routes initialize to a trusted secondary workspace by encoded cwd', async () => {
    const res = await postInitialize(
      `/workspaces/${encodeURIComponent('/ws-b')}/acp`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('acp-connection-id')).toBeTruthy();
  });

  it('meters HTTP requests independently across workspace mounts', async () => {
    const primary = await postInitialize('/acp');
    const secondary = await postInitialize('/workspaces/secondary-id/acp');
    const primaryId = primary.headers.get('acp-connection-id');
    const secondaryId = secondary.headers.get('acp-connection-id');
    expect(primaryId).toBeTruthy();
    expect(secondaryId).toBeTruthy();
    checkRate.mockClear();

    await postMessage('/acp', primaryId!, 2);
    await postMessage('/workspaces/secondary-id/acp', secondaryId!, 3);

    expect(checkRate).toHaveBeenCalledTimes(2);
    const keys = checkRate.mock.calls.map(([key]) => key as string);
    expect(new Set(keys).size).toBe(2);
  });

  it('meters WS requests independently across workspace mounts', async () => {
    checkRate.mockClear();
    await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'unknown/mutation',
    });
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'unknown/mutation',
    });

    expect(checkRate).toHaveBeenCalledTimes(2);
    const keys = checkRate.mock.calls.map(([key]) => key as string);
    expect(new Set(keys).size).toBe(2);
  });

  it('opens and deletes a connection through qualified GET and DELETE', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    const connectionId = initialized.headers.get('acp-connection-id');
    expect(connectionId).toBeTruthy();

    const stream = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connectionId!,
      },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();

    const deleted = await fetch(`${base}/workspaces/secondary-id/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connectionId! },
    });
    expect(deleted.status).toBe(202);
    expect(handle!.getSnapshot().connectionCount).toBe(0);
  });

  it('does not resolve a secondary connection on the primary mount', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    const connectionId = initialized.headers.get('acp-connection-id');
    expect(connectionId).toBeTruthy();

    const primary = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connectionId!,
      },
    });
    expect(primary.status).toBe(404);
  });

  it('keeps ACP shell scoped to the workspace-qualified connection', async () => {
    const secondary = await sendWsRequests('/workspaces/secondary-id/acp', [
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { workspaceCwd: '/ws-b' },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: '_qwen/session/shell',
        params: { sessionId: 'secondary-session', command: 'pwd' },
      },
    ]);
    expect(secondary[1]?.['result']).toMatchObject({
      exitCode: 0,
      output: 'ok',
    });
    expect(secondaryBridge.executeShellCommand).toHaveBeenCalledWith(
      'secondary-session',
      'pwd',
      expect.any(AbortSignal),
      expect.objectContaining({ clientId: 'secondary-client' }),
    );
    expect(primaryBridge.executeShellCommand).not.toHaveBeenCalled();

    const primary = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/session/shell',
      params: { sessionId: 'secondary-session', command: 'pwd' },
    });
    expect(primary['error']).toMatchObject({ code: -32602 });
    expect(primaryBridge.executeShellCommand).not.toHaveBeenCalled();
  });

  it('shares caller-supplied sessionId admission across primary and qualified mounts', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440181';
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    vi.mocked(primaryBridge.spawnOrAttach).mockImplementationOnce(
      async (request) => {
        await primaryGate;
        return {
          sessionId: request.sessionId!,
          workspaceCwd: request.workspaceCwd,
          attached: false,
          clientId: 'primary-client',
        };
      },
    );

    const primary = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.spawnOrAttach).toHaveBeenCalledOnce(),
    );

    const secondary = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws-b',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    expect(secondary['error']).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_id_conflict',
        conflict: 'pending',
      },
    });
    expect(secondaryBridge.spawnOrAttach).not.toHaveBeenCalled();

    releasePrimary();
    await expect(primary).resolves.toMatchObject({
      result: { sessionId },
    });
  });

  it('uses the concrete primary bridge generation for restore admission', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440182';
    await writeStoredSession(sessionId, '/ws');
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    primaryBridge.loadSession = vi.fn(async (request) => {
      await restoreGate;
      return {
        sessionId,
        workspaceCwd: request.workspaceCwd,
        attached: false,
        clientId: request.clientId ?? 'old-primary-client',
        state: {},
        hasActivePrompt: false,
      };
    });

    const first = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId, workspaceCwd: '/ws' },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.loadSession).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    const replacementBridge = makeBridge();
    replacementBridge.resumeSession = vi.fn(async (request) => ({
      sessionId,
      workspaceCwd: request.workspaceCwd,
      attached: false,
      clientId: request.clientId ?? 'new-primary-client',
      state: {},
      hasActivePrompt: false,
    }));
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: replacementBridge,
      }),
      'policy-2',
    );

    const second = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/resume',
      params: { sessionId, workspaceCwd: '/ws' },
    });
    expect(second['error']).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_workspace_conflict',
        conflict: 'pending',
        workspaceId: 'primary-id',
      },
    });
    expect(replacementBridge.resumeSession).not.toHaveBeenCalled();

    releaseRestore();
    await expect(first).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  it.each(['load', 'resume'] as const)(
    'restores session/%s in the selected runtime storage',
    async (action) => {
      const sessionId =
        action === 'load'
          ? '550e8400-e29b-41d4-a716-446655440191'
          : '550e8400-e29b-41d4-a716-446655440192';
      const replacementRuntimeBaseDir = path.join(
        runtimeDir,
        'replacement-runtime',
      );
      await Storage.runWithResolvedRuntimeBaseDir(
        replacementRuntimeBaseDir,
        () => writeStoredSession(sessionId, '/ws'),
      );

      const replacementBridge = makeBridge();
      const restoreSession = vi.fn(
        async (request: { workspaceCwd: string; clientId?: string }) => {
          expect(Storage.getRuntimeBaseDir()).toBe(replacementRuntimeBaseDir);
          return {
            sessionId,
            workspaceCwd: request.workspaceCwd,
            attached: false,
            clientId: request.clientId ?? 'replacement-client',
            state: {},
            hasActivePrompt: false,
          };
        },
      );
      Object.assign(replacementBridge, {
        loadSession: action === 'load' ? restoreSession : vi.fn(),
        resumeSession: action === 'resume' ? restoreSession : vi.fn(),
        getSessionContextStatus: vi.fn(async () => ({ state: {} })),
      });

      const entry = workspaceRegistry.primaryEntry;
      expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
      workspaceRegistry.activateReplacement(
        entry,
        makeRuntime({
          id: 'primary-id',
          cwd: '/ws',
          primary: true,
          trusted: true,
          bridge: replacementBridge,
          sessionRuntimeBaseDir: replacementRuntimeBaseDir,
        }),
        'policy-2',
      );

      const response = await sendWsRequest('/acp', {
        jsonrpc: '2.0',
        id: 2,
        method: `session/${action}`,
        params: { sessionId, workspaceCwd: '/ws' },
      });

      expect(response['error']).toBeUndefined();
      expect(response['result']).toMatchObject({
        sessionId,
        workspaceCwd: '/ws',
        attached: false,
        clientId: expect.any(String),
      });
      expect(restoreSession).toHaveBeenCalledOnce();
    },
  );

  it('rolls back session/new when its generation changes while building the response', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440183';
    let releaseContext!: () => void;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    primaryBridge.getSessionContextStatus = vi.fn(async () => {
      await contextGate;
      return { v: 1 as const, sessionId, workspaceCwd: '/ws', state: {} };
    });

    const pending = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.getSessionContextStatus).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: makeBridge(),
      }),
      'policy-2',
    );
    releaseContext();

    await expect(pending).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  it('rolls back session/fork through the bridge generation that created it', async () => {
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    primaryBridge.branchSession = vi.fn(async (sessionId) => {
      await forkGate;
      return {
        sessionId: 'forked-primary-session',
        workspaceCwd: '/ws',
        attached: false,
        clientId: 'forked-primary-client',
        state: {},
        displayName: 'Forked primary session',
        forkedFrom: { sessionId, displayName: sessionId },
      };
    });
    const pending = sendWsRequests('/acp', [
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { workspaceCwd: '/ws' },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'session/fork',
        params: { sessionId: 'primary-session' },
      },
    ]);
    await vi.waitFor(() =>
      expect(primaryBridge.branchSession).toHaveBeenCalledOnce(),
    );

    const replacementBridge = makeBridge();
    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: replacementBridge,
      }),
      'policy-2',
    );
    releaseFork();

    const responses = await pending;
    expect(responses[1]).toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(
      'forked-primary-session',
      { requireZeroAttaches: true },
    );
    expect(replacementBridge.killSession).not.toHaveBeenCalled();
  });

  it('uses the registry generation guard for qualified ACP mounts', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440184';
    let releaseContext!: () => void;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    secondaryBridge.getSessionContextStatus = vi.fn(async () => {
      await contextGate;
      return { v: 1 as const, sessionId, workspaceCwd: '/ws-b', state: {} };
    });

    const pending = sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws-b',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(secondaryBridge.getSessionContextStatus).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.getEntryByWorkspaceId('secondary-id')!;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    releaseContext();

    await expect(pending).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(secondaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  it('rejects a body workspaceCwd that differs from the selected mount', async () => {
    const response = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/list',
      params: { workspaceCwd: '/ws' },
    });

    expect(response['error']).toMatchObject({ code: -32602 });
  });

  it('updates persisted organization in the selected workspace only', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440180';
    await writeStoredSession(sessionId, '/ws-b');

    const response = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/session/update_organization',
      params: { sessionId, isPinned: true },
    });

    expect(response['result']).toMatchObject({ sessionId, isPinned: true });
    const listed = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/list',
      params: { view: 'organized', group: 'pinned' },
    });
    expect(listed['result']).toMatchObject({
      sessions: [expect.objectContaining({ sessionId, isPinned: true })],
    });

    const legacy = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/session/update_organization',
      params: { sessionId, isPinned: false },
    });
    expect(legacy['error']).toMatchObject({ code: -32602 });

    const secondarySnapshot =
      await createSessionOrganizationService('/ws-b').readSnapshot();
    const primarySnapshot =
      await createSessionOrganizationService('/ws').readSnapshot();
    expect(secondarySnapshot.sessions.get(sessionId)).toMatchObject({
      isPinned: true,
    });
    expect(primarySnapshot.sessions.has(sessionId)).toBe(false);
  });

  it('rejects an untrusted workspace with 403 untrusted_workspace', async () => {
    const res = await postInitialize('/workspaces/untrusted-id/acp');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('untrusted_workspace');
  });

  it('rejects an unknown workspace selector with 400 workspace_mismatch', async () => {
    const res = await postInitialize(
      `/workspaces/${encodeURIComponent('/does-not-exist')}/acp`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('workspace_mismatch');
  });

  it('routes the primary selector to the primary mount', async () => {
    const res = await postInitialize('/workspaces/primary-id/acp');
    expect(res.status).toBe(200);
  });

  it('keeps legacy /acp working', async () => {
    const res = await postInitialize('/acp');
    expect(res.status).toBe(200);
  });

  it('rejects workspace-qualified ACP access to the Live runtime', async () => {
    const liveBridge = makeBridge();
    const restoreSession = async (req: { sessionId: string }) => ({
      sessionId: req.sessionId,
      workspaceCwd: '/live-root',
      attached: req.sessionId.startsWith('live-active'),
      clientId: 'live-client',
      state: {},
      hasActivePrompt: req.sessionId.startsWith('live-active'),
      ...(req.sessionId === 'live-active'
        ? { currentCwd: '/live-root/conversation-live-active' }
        : {}),
    });
    const loadSession = vi.fn(restoreSession);
    const resumeSession = vi.fn(restoreSession);
    const changeSessionCwd = vi.fn(
      async (sessionId: string, req: { path: string }) => ({
        sessionId,
        previousCwd: '/live-root',
        newCwd: req.path,
        warnings: [],
      }),
    );
    Object.assign(liveBridge, {
      loadSession,
      resumeSession,
      changeSessionCwd,
      branchSession: vi.fn(),
      closeSession: vi.fn(async () => undefined),
      killSession: vi.fn(async () => true),
      getSessionContextStatus: vi.fn(async () => ({ state: {} })),
    });
    workspaceRegistry.add(
      makeRuntime({
        id: 'live-id',
        cwd: '/live-root',
        primary: false,
        trusted: true,
        bridge: liveBridge,
        provenance: 'live-conversation',
      }),
    );

    for (const route of [
      '/workspaces/live-id/acp',
      '/workspaces/%2Flive-root/acp',
    ]) {
      const response = await postInitialize(route);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        code: 'workspace_mismatch',
      });
    }

    await expect(
      sendWsRequest('/workspaces/live-id/acp', {
        jsonrpc: '2.0',
        id: 40,
        method: 'session/load',
        params: { sessionId: 'live-session' },
      }),
    ).rejects.toThrow('Unexpected server response: 400');
    await expect(
      sendWsRequest('/workspaces/%2Flive-root/acp', {
        jsonrpc: '2.0',
        id: 41,
        method: 'session/load',
        params: { sessionId: 'live-session' },
      }),
    ).rejects.toThrow('Unexpected server response: 400');
    for (const route of [
      '/workspaces/live-id/voice/stream',
      '/workspaces/%2Flive-root/voice/stream',
    ]) {
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, {
            handshakeTimeout: 2_000,
          });
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        }),
      ).rejects.toThrow('Unexpected server response: 400');
    }
    expect(liveBridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(loadSession).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it('forwards unexpected legacy POST failures to Express', async () => {
    vi.spyOn(handle!.registry, 'create').mockImplementationOnce(() => {
      throw new Error('unexpected registry failure');
    });

    const res = await fetch(`${base}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: INITIALIZE,
    });

    expect(res.status).toBe(500);
  });

  it('exposes qualified HTTP and WS routes with one runtime', async () => {
    const primaryBridge = makeBridge();
    const registry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
      }),
    ]);
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    const singleHandle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as DaemonWorkspaceService,
      enabled: true,
      workspaceRegistry: registry,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () =>
          registry.listManaged().map((runtime) => runtime.bridge),
        getPersistenceTargets: () =>
          registry.listManaged().map((runtime) => ({
            workspaceCwd: runtime.workspaceCwd,
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          registry
            .listEntries()
            .find((entry) => entry.current?.runtime.bridge === bridge)
            ?.workspaceId,
      }),
    })!;
    const singleServer = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    singleHandle.attachServer(singleServer);
    const singlePort = (singleServer.address() as AddressInfo).port;

    try {
      const qualified = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/primary-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(qualified.status).toBe(200);

      const upgradeStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${singlePort}/workspaces/primary-id/acp`,
        );
        ws.on('open', () => {
          ws.close();
          resolve(101);
        });
        ws.on('unexpected-response', (_req, res) => {
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('error', () => resolve(0));
      });
      expect(upgradeStatus).toBe(101);

      const legacy = await fetch(`http://127.0.0.1:${singlePort}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: INITIALIZE,
      });
      expect(legacy.status).toBe(200);

      registry.add(
        makeRuntime({
          id: 'dynamic-id',
          cwd: '/dynamic',
          primary: false,
          trusted: true,
          bridge: makeBridge(),
        }),
      );
      singleHandle.beginWorkspaceDrain('dynamic-id');
      const drainingDynamic = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/dynamic-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(drainingDynamic.status).toBe(503);
      await expect(drainingDynamic.json()).resolves.toMatchObject({
        code: 'workspace_draining',
      });

      singleHandle.cancelWorkspaceDrain('dynamic-id');
      const dynamic = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/dynamic-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(dynamic.status).toBe(200);
    } finally {
      singleHandle.dispose();
      singleServer.closeAllConnections?.();
      await new Promise<void>((resolve) => singleServer.close(() => resolve()));
    }
  });

  it('routes a WS upgrade + initialize to a trusted secondary workspace', async () => {
    const result = await initializeWs('/workspaces/secondary-id/acp');
    expect(result.result?.protocolVersion).toBeGreaterThanOrEqual(1);
    expect(result.result?.agentCapabilities?._meta?.qwen?.workspaceCwd).toBe(
      '/ws-b',
    );
  });

  it('routes a WS upgrade by encoded workspace cwd', async () => {
    const result = await initializeWs(
      `/workspaces/${encodeURIComponent('/ws-b')}/acp`,
    );
    expect(result.result?.agentCapabilities?._meta?.qwen?.workspaceCwd).toBe(
      '/ws-b',
    );
  });

  it('routes workspace-qualified Voice WS by id and encoded cwd', async () => {
    const connect = (selector: string) =>
      new Promise<{ workspaceCwd?: string }>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/${selector}/voice/stream`,
          { handshakeTimeout: 2000 },
        );
        ws.on('message', (data: WebSocket.RawData) => {
          resolve(JSON.parse(data.toString()) as { workspaceCwd?: string });
        });
        ws.on('error', reject);
      });

    await expect(connect('secondary-id')).resolves.toEqual({
      workspaceCwd: '/ws-b',
    });
    await expect(connect(encodeURIComponent('/ws-b'))).resolves.toEqual({
      workspaceCwd: '/ws-b',
    });
    expect(workspaceVoiceConnection).toHaveBeenCalledTimes(2);
    expect(workspaceVoiceConnection.mock.calls[0]?.[0]).toBe(secondaryRuntime);
    expect(workspaceVoiceConnection.mock.calls[1]?.[0]).toBe(secondaryRuntime);
  });

  it('rejects unknown and untrusted workspace-qualified Voice WS upgrades', async () => {
    const status = (selector: string) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/${selector}/voice/stream`,
          { handshakeTimeout: 2000 },
        );
        ws.on('unexpected-response', (_req, response) => {
          resolve(response.statusCode ?? 0);
          ws.terminate();
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('rejected Voice WS upgrade should not open'));
        });
        ws.on('error', (err) =>
          reject(
            new Error(
              `unexpected Voice WS error for ${selector}: ${err.message}`,
            ),
          ),
        );
      });

    await expect(status('missing')).resolves.toBe(400);
    await expect(status('untrusted-id')).resolves.toBe(403);
    expect(workspaceVoiceConnection).not.toHaveBeenCalled();
  });

  it('rejects an encoded relative workspace-qualified Voice selector', async () => {
    const relativeSelector = path.relative(process.cwd(), '/ws-b');
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/${encodeURIComponent(relativeSelector)}/voice/stream`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, response) => {
        resolve(response.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('relative Voice WS selector should not open'));
      });
      ws.on('error', reject);
    });

    expect(status).toBe(400);
    expect(workspaceVoiceConnection).not.toHaveBeenCalled();
  });

  it('rejects a WS upgrade to an untrusted workspace', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/untrusted-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('untrusted WS upgrade should not open'));
      });
      ws.on('error', (err) =>
        reject(new Error(`unexpected ACP WS error: ${err.message}`)),
      );
    });
    expect(status).toBe(403);
  });

  it('returns 503 server_disposed after dispose()', async () => {
    handle?.dispose();
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('server_disposed');
  });

  it('creates a remember lane on demand but never after dispose()', () => {
    // A trusted secondary registered after mount has no lane until one is
    // created on demand.
    workspaceRegistry.add(
      makeRuntime({
        id: 'late-id',
        cwd: '/ws-late',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    expect(handle?.getWorkspaceRememberLane('late-id')).toBeUndefined();
    expect(handle?.ensureWorkspaceRememberLane('late-id')).toBeDefined();
    expect(handle?.getWorkspaceRememberLane('late-id')).toBeDefined();

    handle?.dispose();
    workspaceRegistry.add(
      makeRuntime({
        id: 'late-2',
        cwd: '/ws-late-2',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    // The create-after-dispose path must stay closed (the resolver's 503 is the
    // right answer); without the guard this would allocate a
    // dispatcher/registry/lane that nothing will ever tear down.
    expect(handle?.ensureWorkspaceRememberLane('late-2')).toBeUndefined();
    expect(handle?.getWorkspaceRememberLane('late-2')).toBeUndefined();
  });

  it('closes a WS upgraded before dispose without allowing initialize', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
      { handshakeTimeout: 2000 },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('WebSocket stayed open after ACP disposal')),
        2000,
      );
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    handle!.dispose();
    try {
      await closed;
      expect(handle!.getSnapshot().connectionCount).toBe(0);
    } finally {
      ws.terminate();
    }
  });

  it('counts and closes an uninitialized workspace WebSocket on removal', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
      { handshakeTimeout: 2000 },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(1);

    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error('Workspace WebSocket stayed open after removal')),
        2000,
      );
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    await closed;

    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(0);
    await expect(initializeWs('/acp')).resolves.toMatchObject({
      result: {
        agentCapabilities: { _meta: { qwen: { workspaceCwd: '/ws' } } },
      },
    });
  });

  it('disposes only the target live WebSocket and allows a fresh mount', async () => {
    const connect = (pathname: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
          handshakeTimeout: 2000,
        });
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as { id?: number };
          if (message.id === 1) resolve(ws);
        });
        ws.on('error', reject);
      });
    const primaryWs = await connect('/acp');
    const secondaryWs = await connect('/workspaces/secondary-id/acp');
    const secondaryClosed = new Promise<void>((resolve) => {
      secondaryWs.once('close', () => resolve());
    });

    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    workspaceRegistry.completeDrain(secondaryRuntime);
    await secondaryClosed;

    const primaryReply = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        primaryWs.once('message', (data: WebSocket.RawData) => {
          try {
            resolve(JSON.parse(data.toString()) as Record<string, unknown>);
          } catch (err) {
            reject(err as Error);
          }
        });
      },
    );
    primaryWs.send(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown/mutation' }),
    );
    expect(await primaryReply).toMatchObject({ id: 2 });
    primaryWs.close();

    workspaceRegistry.add(
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    await expect(
      initializeWs('/workspaces/secondary-id/acp'),
    ).resolves.toMatchObject({
      result: {
        agentCapabilities: { _meta: { qwen: { workspaceCwd: '/ws-b' } } },
      },
    });
  });

  it('rejects an upgrade whose listener starts after disposal', async () => {
    server.prependOnceListener('upgrade', () => handle!.dispose());

    const outcome = await new Promise<'opened' | 'rejected'>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.once('open', () => {
        ws.terminate();
        resolve('opened');
      });
      ws.once('unexpected-response', () => {
        ws.terminate();
        resolve('rejected');
      });
      ws.once('error', () => resolve('rejected'));
    });

    expect(outcome).toBe('rejected');
    expect(handle!.getSnapshot().connectionCount).toBe(0);
  });

  it('does not reattach a WebSocket listener after disposal', () => {
    handle!.dispose();
    const listenerCount = server.listenerCount('upgrade');

    handle!.attachServer(server);

    expect(server.listenerCount('upgrade')).toBe(listenerCount);
  });

  it('aggregates a connection snapshot across primary + trusted secondary mounts', async () => {
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(200);

    const snap = handle!.getSnapshot();
    // primary (workspaceId null) + the trusted secondary only; untrusted
    // workspaces get no mount, so they never appear in the aggregate snapshot.
    expect(snap.mounts).toHaveLength(2);
    expect(snap.mounts.find((m) => m.primary)?.workspaceId).toBeNull();
    const ids = snap.mounts.map((m) => m.workspaceId);
    expect(ids).toContain('secondary-id');
    expect(ids).not.toContain('untrusted-id');
    expect(snap.connectionCount).toBe(1);
    expect(snap.connections).toEqual([
      expect.objectContaining({
        workspaceId: 'secondary-id',
        workspaceCwd: '/ws-b',
        primary: false,
      }),
    ]);
  });

  it('drains, rolls back, disposes, and recreates a secondary mount', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    expect(initialized.status).toBe(200);
    expect(handle!.getWorkspaceActivity('secondary-id')).toEqual({
      acpConnections: 1,
      memoryTasks: 0,
    });

    handle!.beginWorkspaceDrain('secondary-id');
    const draining = await postInitialize('/workspaces/secondary-id/acp');
    expect(draining.status).toBe(503);
    expect(draining.headers.get('retry-after')).toBe('5');
    await expect(draining.json()).resolves.toMatchObject({
      code: 'workspace_draining',
    });

    handle!.cancelWorkspaceDrain('secondary-id');
    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );

    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    const registryDraining = await postInitialize(
      '/workspaces/secondary-id/acp',
    );
    expect(registryDraining.status).toBe(503);
    await expect(registryDraining.json()).resolves.toMatchObject({
      code: 'workspace_draining',
    });
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    workspaceRegistry.completeDrain(secondaryRuntime);
    expect(handle!.getWorkspaceActivity('secondary-id')).toEqual({
      acpConnections: 0,
      memoryTasks: 0,
    });
    expect(
      handle!
        .getSnapshot()
        .mounts.some((mount) => mount.workspaceId === 'secondary-id'),
    ).toBe(false);

    const replacementBridge = makeBridge();
    workspaceRegistry.add(
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: replacementBridge,
      }),
    );
    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );
    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(1);
  });

  it('does not recreate a disposed mount from a transitioning generation', async () => {
    const entry = workspaceRegistry.getEntryByWorkspaceId('secondary-id')!;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.disposeWorkspace('secondary-id');

    const transitioning = await postInitialize('/workspaces/secondary-id/acp');
    expect(transitioning.status).toBe(503);
    expect(transitioning.headers.get('retry-after')).toBe('1');
    await expect(transitioning.json()).resolves.toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(
      handle!
        .getSnapshot()
        .mounts.some((mount) => mount.workspaceId === 'secondary-id'),
    ).toBe(false);

    const replacement = makeRuntime({
      id: 'secondary-id',
      cwd: '/ws-b',
      primary: false,
      trusted: true,
      bridge: makeBridge(),
    });
    workspaceRegistry.activateReplacement(entry, replacement, 'policy-2');
    handle!.cancelWorkspaceDrain('secondary-id');

    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );
  });

  it('returns a structured workspace_draining error on an existing WebSocket', async () => {
    const reply = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            handle!.beginWorkspaceDrain('secondary-id');
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'unknown/mutation',
              }),
            );
            return;
          }
          if (message['id'] === 2) {
            ws.close();
            resolve(message);
          }
        });
        ws.on('error', reject);
      },
    );

    expect(reply).toMatchObject({
      error: {
        data: {
          code: 'workspace_draining',
          workspaceCwd: '/ws-b',
        },
      },
    });
  });

  it('rejects a new WebSocket upgrade while its workspace is draining', async () => {
    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');

    const response = await new Promise<{
      status: number | undefined;
      retryAfter: string | string[] | undefined;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve({
          status: res.statusCode,
          retryAfter: res.headers['retry-after'],
        });
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('draining workspace WS upgrade should not open'));
      });
      ws.on('error', reject);
    });

    expect(response).toEqual({ status: 503, retryAfter: '5' });
  });

  it('does not apply primary ACP drain to an extra WebSocket route', async () => {
    handle!.beginWorkspaceDrain('primary-id');

    const message = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/test-extra`, {
        handshakeTimeout: 2000,
      });
      ws.on('message', (data: WebSocket.RawData) => resolve(data.toString()));
      ws.on('error', reject);
    });

    expect(message).toBe('extra-ready');
  });

  it('keeps primary-scoped extra routes behind the primary drain gate', async () => {
    handle!.beginWorkspaceDrain('primary-id');

    const status = await new Promise<number | undefined>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/test-primary-extra`, {
        handshakeTimeout: 2000,
      });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('primary-scoped extra route should not open'));
      });
      ws.on('error', reject);
    });

    expect(status).toBe(503);
  });

  it('rejects unowned and spoofed correlation frames during drain', async () => {
    const replies = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const received: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            handle!.beginWorkspaceDrain('secondary-id');
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }));
            ws.send(
              JSON.stringify({ type: 'cdp_result', requestId: 'unknown' }),
            );
            ws.send(
              JSON.stringify({
                type: 'mcp_message',
                id: 'unknown',
                server: 'missing',
                payload: {},
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'unknown/mutation',
              }),
            );
            return;
          }
          received.push(message);
          if (message['id'] === 2) {
            ws.close();
            resolve(received);
          }
        });
        ws.on('error', reject);
      },
    );

    expect(replies).toHaveLength(4);
    for (const reply of replies) {
      expect(reply).toMatchObject({
        error: { data: { code: 'workspace_draining' } },
      });
    }
  });

  it('rejects a raw WS upgrade whose selector is a dot-segment (%2e%2e)', async () => {
    // `ws` normalizes the client URL (/workspaces/%2e%2e/acp -> /acp), so the
    // real attack surface — a raw, non-normalized request-target — must be
    // exercised with a bare socket. The daemon parses the raw request-target
    // (not `new URL().pathname`) and destroys the socket before any mount.
    const { createConnection } = await import('node:net');
    const outcome = await new Promise<'closed' | 'upgraded'>(
      (resolve, reject) => {
        const socket = createConnection(port, '127.0.0.1', () => {
          socket.write(
            'GET /workspaces/%2e%2e/acp HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        let buf = '';
        socket.setTimeout(2000, () => {
          socket.destroy();
          reject(new Error('timeout waiting for raw upgrade outcome'));
        });
        socket.on('data', (d) => {
          buf += d.toString();
        });
        socket.on('close', () =>
          resolve(buf.includes('101') ? 'upgraded' : 'closed'),
        );
        socket.on('error', () => resolve('closed'));
      },
    );
    expect(outcome).toBe('closed');
  });

  it('serves device-flow on a trusted secondary workspace via the shared registry', async () => {
    // Regression for the reviewer Critical: an earlier per-runtime device-flow
    // registry left secondary mounts unauthenticated ("Device flow not
    // configured"). With the daemon-global registry shared into every mount, the
    // request reaches provider resolution instead — an unsupported-provider
    // error here — which proves the registry is wired (never "not configured").
    const reply = await new Promise<{
      error?: { message?: string; data?: { errorKind?: string } };
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString()) as { id?: number };
          if (msg.id === 1) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: '_qwen/workspace/auth/device_flow/start',
                params: { providerId: 'qwen' },
              }),
            );
            return;
          }
          if (msg.id === 2) {
            ws.close();
            resolve(
              msg as {
                error?: { message?: string; data?: { errorKind?: string } };
              },
            );
          }
        } catch (err) {
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
    expect(reply.error?.message ?? '').not.toContain('not configured');
    expect(reply.error?.data?.errorKind).toBe('unsupported_provider');
  });

  it('runs secondary workspace remember tasks on the secondary bridge', async () => {
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/memory/remember',
      params: { content: 'shared memory', scope: 'user' },
    });

    await vi.waitFor(() => {
      expect(secondaryBridge.runWorkspaceMemoryRemember).toHaveBeenCalledWith({
        content: 'shared memory',
        contextMode: 'workspace',
        scope: 'user',
      });
    });
    expect(primaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
  });

  it('rejects an unsupported workspace remember scope before the bridge', async () => {
    const reply = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/memory/remember',
      params: { content: 'wrong scope', scope: 'global' },
    });

    expect(reply).toMatchObject({
      error: {
        code: -32602,
        message: '`scope` must be "project", "user", or omitted',
      },
    });
    expect(secondaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
  });

  it('runs secondary workspace forget tasks on the secondary bridge with scope', async () => {
    vi.mocked(
      secondaryBridge.isWorkspaceMemoryRememberAvailable,
    ).mockResolvedValue(false);
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/memory/forget',
      params: { query: 'old preference', scope: 'user' },
    });

    await vi.waitFor(() => {
      expect(secondaryBridge.runWorkspaceMemoryForget).toHaveBeenCalledWith({
        query: 'old preference',
        scope: 'user',
      });
    });
    expect(primaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();
  });

  it('rejects an unsupported workspace forget scope before the bridge', async () => {
    const reply = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/memory/forget',
      params: { query: 'wrong scope', scope: 'global' },
    });

    expect(reply).toMatchObject({
      error: {
        code: -32602,
        message: '`scope` must be "project", "user", or omitted',
      },
    });
    expect(secondaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();
  });

  it('rejects a WS upgrade to an unknown workspace selector', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/does-not-exist/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('unknown-selector WS upgrade should not open'));
      });
      ws.on('error', () => resolve(400));
    });
    expect(status).toBe(400);
  });

  it('sanitizes decoded selectors before logging WS rejection', async () => {
    vi.mocked(writeStderrLine).mockClear();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/evil%0AFORGED/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', () => {
        ws.terminate();
        resolve();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('unknown workspace selector should not upgrade'));
      });
      ws.on('error', () => resolve());
    });

    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('workspace-mismatch evil FORGED'),
    );
    for (const [message] of vi.mocked(writeStderrLine).mock.calls) {
      // eslint-disable-next-line no-control-regex
      expect(message).not.toMatch(/[\r\n\u001b]/u);
    }
  });

  it('does not let a secondary workspace claim the CDP tunnel', async () => {
    // The CDP-bridge claim is gated on activeMount.primary, so a secondary
    // workspace sending the CDP client name must NOT register the process-wide
    // tunnel (which would hijack browser automation from the primary).
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'qwen-cdp-bridge' } },
          }),
        ),
      );
      ws.on('message', () => {
        ws.close();
        resolve();
      });
      ws.on('error', reject);
    });
    expect(cdpRegistry.hasActive()).toBe(false);
  });
});

describe('extra WS routes under SSE admission saturation (issue #17554)', () => {
  let server: Server;
  let handle: AcpHttpHandle | undefined;
  let port: number;

  beforeEach(async () => {
    const bridge = makeBridge();
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    handle = mountAcpHttp(app, bridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge],
        getPersistenceTargets: () => [],
        getBridgeWorkspaceId: () => 'ws',
      }),
      workspaceRememberLane: new WorkspaceRememberTaskLane(bridge),
      sseAdmissionCaps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
      extraWsRoutes: [
        {
          path: '/test-extra',
          onConnection: (ws) => {
            ws.send('extra-ready');
            ws.close(1000, 'done');
          },
        },
      ],
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        handle?.attachServer(server);
        resolve();
      });
    });
  });

  afterEach(async () => {
    handle?.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('admits extra WS upgrades at saturation while ACP upgrades are refused', async () => {
    // Extra WS surfaces (voice etc.) keep their own gates — the shared SSE
    // cap must neither refuse nor count them (design non-goal, review R1-7).
    const before = getSseOccupancy();
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      // Positive control: the ACP upgrade gate is live in this mount.
      const acpStatus = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
          handshakeTimeout: 2000,
        });
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('open', () => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error('ACP upgrade admitted at saturation'));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(acpStatus).toBe(503);

      // The extra route upgrades (101) and speaks its own protocol.
      const extraMessage = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/test-extra`, {
          handshakeTimeout: 2000,
        });
        ws.on('message', (data) => {
          if (settled) return;
          settled = true;
          ws.close();
          resolve(String(data));
        });
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error(`extra route refused: ${res.statusCode}`));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(extraMessage).toBe('extra-ready');
      // Only the synthetic stream counts; the extra upgrade added nothing.
      expect(getSseOccupancy().total).toBe(before.total + 1);
    } finally {
      release();
    }
  });
});

describe('plural ACP mounts under SSE admission (issue #17554, review R1-3/R1-4)', () => {
  let server: Server;
  let handle: AcpHttpHandle | undefined;
  let base: string;

  beforeEach(async () => {
    const primaryBridge = makeBridge();
    const secondaryBridge = makeBridge();
    const registry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
        env: PARENT_ENV,
      }),
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: secondaryBridge,
        env: PARENT_ENV,
      }),
    ]);
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    handle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => registry.listManaged().map((r) => r.bridge),
        getPersistenceTargets: () =>
          registry.listManaged().map((r) => ({
            workspaceCwd: r.workspaceCwd,
            runtimeBaseDir: r.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          registry
            .listEntries()
            .find((e) => e.current?.runtime.bridge === bridge)?.workspaceId,
      }),
      workspaceRegistry: registry,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      sseAdmissionCaps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        handle?.attachServer(server);
        resolve();
      });
    });
  });

  afterEach(async () => {
    handle?.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function initialize(pathname: string): Promise<string> {
    const res = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(200);
    const connId = res.headers.get('acp-connection-id');
    expect(connId).toBeTruthy();
    await res.json();
    return connId!;
  }

  it('gates and counts the plural SSE mount like the primary', async () => {
    // The issue's motivating shape: secondary workspace mounts must not
    // bypass the shared gate/count just because they funnel through
    // resolvePluralMount into the same handler.
    const before = getSseOccupancy();
    const connId = await initialize('/workspaces/secondary-id/acp');
    const stream = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(stream.status).toBe(200);
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().bySurface.acpSse).toBe(
          before.bySurface.acpSse + 1,
        );
      },
      { timeout: 5_000 },
    );
    // The cap is now full: a second plural stream is refused explicitly.
    const connId2 = await initialize('/workspaces/secondary-id/acp');
    const refused = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId2,
      },
    });
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { code: string }).code).toBe(
      'sse_connection_limit_exceeded',
    );
    await stream.body!.cancel();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  });

  it('refuses plural WS upgrades at the cap before the upgrade', async () => {
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(
          `${base.replace('http', 'ws')}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('open', () => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error('plural WS upgraded at saturation'));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(status).toBe(503);
    } finally {
      release();
    }
  });

  it('keeps the session-ownership 403 terminal at saturation', async () => {
    // Authorization precedes resource admission: a foreign session id must
    // get its terminal 403 even when the cap is full — a retryable 503
    // would loop the client forever against a request that can never
    // succeed (review R1-3).
    const connB = await initialize('/workspaces/secondary-id/acp');
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      const foreign = await fetch(`${base}/workspaces/secondary-id/acp`, {
        headers: {
          accept: 'text/event-stream',
          'acp-connection-id': connB,
          'acp-session-id': 'secondary-session',
        },
      });
      expect(foreign.status).toBe(403);
      expect(((await foreign.json()) as { error: string }).error).toBe(
        'Session not owned by this connection',
      );
    } finally {
      release();
    }
  });
});
