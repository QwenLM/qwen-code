/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from './acp-session-bridge.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import type { ServeOptions } from './types.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';

const HOST = '127.0.0.1:4170';
const PRIMARY_CWD = path.resolve(path.sep, 'work', 'primary');
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
};

const testApps: Array<ReturnType<typeof createServeApp>> = [];

function makeSummary(
  sessionId: string,
  workspaceCwd: string,
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd,
    createdAt: '2026-07-08T00:00:00.000Z',
    updatedAt: '2026-07-08T00:01:00.000Z',
    displayName: sessionId,
    clientCount: 1,
    hasActivePrompt: false,
    ...overrides,
  };
}

function makeStubBridge(
  workspaceCwd: string,
  summaries: BridgeSessionSummary[],
): { bridge: AcpSessionBridge; listCalls: string[] } {
  const listCalls: string[] = [];
  const target: Record<string, unknown> = {
    getSessionCatalogVersion: () => ({
      generation: `generation-${workspaceCwd}`,
      revision: 0,
    }),
    listWorkspaceSessions: (cwd: string) => {
      listCalls.push(cwd);
      return summaries.filter((summary) => summary.workspaceCwd === cwd);
    },
  };
  const bridge = new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop as string];
      return typeof prop === 'string' ? vi.fn() : undefined;
    },
  }) as unknown as AcpSessionBridge;
  return { bridge, listCalls };
}

function makeRuntime(input: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  bridge: AcpSessionBridge;
  provenance?: WorkspaceRuntimeProvenance;
}): WorkspaceRuntime {
  return {
    ...input,
    generationGuard: createWorkspaceGenerationGuard(),
    sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
    env: { mode: 'parent-process', overlayKeys: [] },
    workspaceService: {} as DaemonWorkspaceService,
    routeFileSystemFactory: {
      forRequest: vi.fn(() => ({})),
    } as unknown as WorkspaceFileSystemFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
  };
}

function createHarness(input: {
  internalCwd: string;
  trusted: boolean;
  summaries?: BridgeSessionSummary[];
}) {
  const primaryBridge = makeStubBridge(PRIMARY_CWD, [
    makeSummary('primary-session', PRIMARY_CWD),
  ]);
  const internalBridge = makeStubBridge(
    input.internalCwd,
    input.summaries ?? [
      makeSummary('live-session', input.internalCwd, {
        hasRunningBackgroundTasks: true,
      }),
    ],
  );
  const registry = createWorkspaceRegistry([
    makeRuntime({
      workspaceId: 'primary-id',
      workspaceCwd: PRIMARY_CWD,
      primary: true,
      trusted: true,
      bridge: primaryBridge.bridge,
    }),
    makeRuntime({
      workspaceId: 'live-id',
      workspaceCwd: input.internalCwd,
      primary: false,
      trusted: input.trusted,
      bridge: internalBridge.bridge,
      provenance: 'live-conversation',
    }),
  ]);
  const app = createServeApp(
    { ...baseOpts, workspace: PRIMARY_CWD },
    undefined,
    { workspaceRegistry: registry, daemonEnv: {} },
  );
  testApps.push(app);
  return {
    app,
    registry,
    primaryListCalls: primaryBridge.listCalls,
    internalListCalls: internalBridge.listCalls,
  };
}

const liveStatePath = (selector: string) =>
  `/workspaces/${selector}/sessions/live-state`;

describe('internal live-conversation workspace live-state routes', () => {
  let previousRuntimeDir: string | undefined;
  let testRuntimeDir: string;

  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    testRuntimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-state-internal-test-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = testRuntimeDir;
  });

  afterEach(async () => {
    await Promise.all(
      testApps.splice(0).map((app) => getServeAppLifecycle(app).close()),
    );
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fsp.rm(testRuntimeDir, { recursive: true, force: true });
  });

  it('serves a trusted internal workspace by exact id or cwd', async () => {
    const internalCwd = path.resolve(path.sep, 'work', 'live-conversations');
    const harness = createHarness({ internalCwd, trusted: true });
    for (const selector of ['live-id', encodeURIComponent(internalCwd)]) {
      const res = await request(harness.app)
        .get(liveStatePath(selector))
        .set('Host', HOST)
        .expect(200);
      expect(res.body.sessions).toEqual([
        expect.objectContaining({
          sessionId: 'live-session',
          hasRunningBackgroundTasks: true,
        }),
      ]);
    }
    expect(harness.internalListCalls).toEqual([internalCwd, internalCwd]);
    expect(harness.primaryListCalls).toEqual([]);
  });

  it('rejects aliases and untrusted internal workspaces without reading bridges', async () => {
    const internalCwd = path.resolve(path.sep, 'work', 'live-aliases');
    const trusted = createHarness({ internalCwd, trusted: true });
    const alias = `${internalCwd}${path.sep}.`;
    const aliasRes = await request(trusted.app)
      .get(liveStatePath(encodeURIComponent(alias)))
      .set('Host', HOST)
      .expect(400);
    expect(aliasRes.body.code).toBe('workspace_mismatch');
    expect(trusted.internalListCalls).toEqual([]);
    expect(trusted.primaryListCalls).toEqual([]);

    const untrusted = createHarness({ internalCwd, trusted: false });
    const untrustedRes = await request(untrusted.app)
      .get(liveStatePath('live-id'))
      .set('Host', HOST)
      .expect(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');
    expect(untrusted.internalListCalls).toEqual([]);
    expect(untrusted.primaryListCalls).toEqual([]);
  });

  it('returns 503 conversation_runtime_unavailable for a non-active internal workspace', async () => {
    const internalCwd = path.resolve(path.sep, 'work', 'live-inactive');
    const harness = createHarness({ internalCwd, trusted: true });
    const entry = harness.registry.getManagedEntryByWorkspaceId('live-id');
    expect(entry).toBeDefined();
    harness.registry.beginReplacement(entry!, 'policy-2');
    const res = await request(harness.app)
      .get(liveStatePath('live-id'))
      .set('Host', HOST)
      .expect(503);
    expect(res.body.code).toBe('conversation_runtime_unavailable');
    expect(res.headers['retry-after']).toBeDefined();
    expect(harness.internalListCalls).toEqual([]);
  });

  it('batch-serves trusted internal workspaces and rejects untrusted or inactive ones safely', async () => {
    const internalCwd = path.resolve(path.sep, 'work', 'live-batch');
    const trusted = createHarness({ internalCwd, trusted: true });
    const accepted = await request(trusted.app)
      .post('/sessions/live-state')
      .set('Host', HOST)
      .send({ workspaces: [internalCwd] })
      .expect(200);
    expect(accepted.body.workspaces).toEqual([
      expect.objectContaining({
        workspace: internalCwd,
        workspaceId: 'live-id',
        cwd: internalCwd,
        sessions: [
          expect.objectContaining({
            sessionId: 'live-session',
            hasRunningBackgroundTasks: true,
          }),
        ],
      }),
    ]);
    expect(trusted.internalListCalls).toEqual([internalCwd]);

    const untrusted = createHarness({ internalCwd, trusted: false });
    const untrustedRes = await request(untrusted.app)
      .post('/sessions/live-state')
      .set('Host', HOST)
      .send({ workspaces: ['live-id'] })
      .expect(200);
    expect(untrustedRes.body.workspaces).toEqual([
      {
        workspace: 'live-id',
        workspaceId: 'live-id',
        cwd: internalCwd,
        error: {
          status: 403,
          code: 'untrusted_workspace',
          message: expect.any(String),
        },
      },
    ]);
    expect(untrusted.internalListCalls).toEqual([]);

    const inactive = createHarness({ internalCwd, trusted: true });
    const entry = inactive.registry.getManagedEntryByWorkspaceId('live-id');
    inactive.registry.beginReplacement(entry!, 'policy-2');
    const inactiveRes = await request(inactive.app)
      .post('/sessions/live-state')
      .set('Host', HOST)
      .send({ workspaces: ['live-id'] })
      .expect(200);
    expect(inactiveRes.body.workspaces[0]).toMatchObject({
      workspaceId: 'live-id',
      error: { status: 503, code: 'workspace_runtime_unavailable' },
    });
    expect(inactive.internalListCalls).toEqual([]);
  });
});
