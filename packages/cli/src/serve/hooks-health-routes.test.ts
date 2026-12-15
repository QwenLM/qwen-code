/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { createServeApp } from './server.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from './fs/index.js';
import type { ServeOptions } from './types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4198,
  mode: 'http-bridge',
};

const HOST = `127.0.0.1:${baseOpts.port}`;

describe('Daemon hooks routes includeHealth opt-in forwarding', () => {
  it('forwards includeHealth on /workspace/hooks, /workspaces/:workspace/hooks (including untrusted), and /session/:id/hooks', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'hooks-health-routes-'),
    );
    const primaryCwd = canonicalizeWorkspace(path.join(scratch, 'primary'));
    const secondaryCwd = canonicalizeWorkspace(path.join(scratch, 'secondary'));
    await fsp.mkdir(primaryCwd, { recursive: true });
    await fsp.mkdir(secondaryCwd, { recursive: true });

    const primaryWorkspaceHooks = vi.fn(async (_ctx, options) => ({
      v: 1,
      workspaceCwd: primaryCwd,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
      echoedIncludeHealth: options?.includeHealth ?? false,
    }));
    const secondaryWorkspaceHooks = vi.fn(async (_ctx, options) => ({
      v: 1,
      workspaceCwd: secondaryCwd,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
      pendingApproval: true,
      echoedIncludeHealth: options?.includeHealth ?? false,
    }));
    const primarySessionHooks = vi.fn(async (sessionId: string, options) => ({
      v: 1,
      sessionId,
      workspaceCwd: primaryCwd,
      disabled: false,
      hooks: [],
      echoedIncludeHealth: options?.includeHealth ?? false,
    }));

    const makeBridge = (
      sessionHooksFn: typeof primarySessionHooks,
      ownsSess1: boolean,
    ): AcpSessionBridge =>
      ({
        permissionPolicy: 'first-responder',
        knownClientIds: () => new Set<string>(['client-1']),
        publishWorkspaceEvent: vi.fn(),
        invokeWorkspaceCommand: vi.fn(async () => ({})),
        getSessionHooksStatus: sessionHooksFn,
        getSessionSummary: (id: string) => {
          if (ownsSess1 && id === 'sess-1') {
            return { id, cwd: primaryCwd };
          }
          throw new SessionNotFoundError(id);
        },
        hasSession: (id: string) => ownsSess1 && id === 'sess-1',
        listSessions: () =>
          ownsSess1 ? [{ id: 'sess-1', cwd: primaryCwd }] : [],
        getSession: (id: string) =>
          ownsSess1 && id === 'sess-1' ? { id, cwd: primaryCwd } : undefined,
      }) as unknown as AcpSessionBridge;

    const makeWorkspaceService = (
      hooksFn: typeof primaryWorkspaceHooks,
    ): DaemonWorkspaceService =>
      ({
        getWorkspaceHooksStatus: hooksFn,
      }) as unknown as DaemonWorkspaceService;

    const primaryRuntime: WorkspaceRuntime = {
      workspaceId: hashDaemonWorkspace(primaryCwd),
      workspaceCwd: primaryCwd,
      sessionRuntimeBaseDir: path.join(primaryCwd, '.runtime'),
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: makeBridge(primarySessionHooks, true),
      workspaceService: makeWorkspaceService(primaryWorkspaceHooks),
      routeFileSystemFactory: createWorkspaceFileSystemFactory({
        boundWorkspaces: [primaryCwd],
        trusted: true,
        emit: () => {},
      }),
      clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      generationGuard: createWorkspaceGenerationGuard(),
    };

    const secondaryRuntime: WorkspaceRuntime = {
      workspaceId: hashDaemonWorkspace(secondaryCwd),
      workspaceCwd: secondaryCwd,
      sessionRuntimeBaseDir: path.join(secondaryCwd, '.runtime'),
      primary: false,
      trusted: false, // untrusted: /workspaces/:workspace/hooks must stay readable
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: makeBridge(vi.fn(), false),
      workspaceService: makeWorkspaceService(secondaryWorkspaceHooks),
      routeFileSystemFactory: createWorkspaceFileSystemFactory({
        boundWorkspaces: [secondaryCwd],
        trusted: false,
        emit: () => {},
      }),
      clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      generationGuard: createWorkspaceGenerationGuard(),
    };

    const workspaceRegistry = createWorkspaceRegistry([
      primaryRuntime,
      secondaryRuntime,
    ]);

    const app = createServeApp(
      { ...baseOpts, workspace: primaryCwd },
      undefined,
      { workspaceRegistry },
    );

    try {
      // 1. Primary /workspace/hooks: default false, opt-in true
      const wsDefault = await request(app)
        .get('/workspace/hooks')
        .set('Host', HOST);
      expect(wsDefault.status).toBe(200);
      expect(primaryWorkspaceHooks).toHaveBeenLastCalledWith(
        expect.anything(),
        { includeHealth: false },
      );

      const wsOptIn = await request(app)
        .get('/workspace/hooks?includeHealth=true')
        .set('Host', HOST);
      expect(wsOptIn.status).toBe(200);
      expect(primaryWorkspaceHooks).toHaveBeenLastCalledWith(
        expect.anything(),
        { includeHealth: true },
      );

      // 2. Qualified /workspaces/:workspace/hooks on an UNTRUSTED workspace
      const qualDefault = await request(app)
        .get(
          `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceId)}/hooks`,
        )
        .set('Host', HOST);
      expect(qualDefault.status).toBe(200);
      expect(qualDefault.body.pendingApproval).toBe(true);
      expect(secondaryWorkspaceHooks).toHaveBeenLastCalledWith(
        expect.anything(),
        { includeHealth: false },
      );

      const qualOptIn = await request(app)
        .get(
          `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceId)}/hooks?includeHealth=true`,
        )
        .set('Host', HOST);
      expect(qualOptIn.status).toBe(200);
      expect(secondaryWorkspaceHooks).toHaveBeenLastCalledWith(
        expect.anything(),
        { includeHealth: true },
      );

      // 3. Session /session/:id/hooks: default false, opt-in true
      const sessDefault = await request(app)
        .get('/session/sess-1/hooks')
        .set('Host', HOST);
      expect(sessDefault.status).toBe(200);
      expect(primarySessionHooks).toHaveBeenLastCalledWith('sess-1', {
        includeHealth: false,
      });

      const sessOptIn = await request(app)
        .get('/session/sess-1/hooks?includeHealth=true')
        .set('Host', HOST);
      expect(sessOptIn.status).toBe(200);
      expect(primarySessionHooks).toHaveBeenLastCalledWith('sess-1', {
        includeHealth: true,
      });
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});
