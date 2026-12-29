/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  serverTestEnvironmentRoot,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import * as os from 'node:os';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
} from './acp-http/client-mcp-sender-registry.js';

describe('createServeApp ServeAppDeps.fsFactory wiring (#4175 PR 18)', () => {
  it.each([true, false, undefined])(
    'authorizes default bridge workflow mode writes from its live owner (trusted=%s)',
    (trusted) => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => {
          if (sessionId !== 'owned-session') {
            throw new SessionNotFoundError(sessionId);
          }
          return {
            sessionId,
            workspaceCwd: process.cwd(),
            createdAt: '2026-10-25T00:00:00Z',
            clientCount: 1,
            hasActivePrompt: false,
          };
        },
      });
      const createBridge = vi
        .spyOn(acpBridge, 'createAcpSessionBridge')
        .mockReturnValue(bridge);
      try {
        const app = createServeApp(baseOpts, undefined, {
          ...(trusted !== undefined
            ? { primaryWorkspaceTrusted: trusted }
            : {}),
        });
        const registry = app.locals['workspaceRegistry'] as WorkspaceRegistry;
        const options = createBridge.mock.calls[0]![0];
        expect(options.isWorkflowModeWriteAllowed).toBeTypeOf('function');
        expect(options.isWorkflowModeWriteAllowed!('missing-session')).toBe(
          false,
        );
        options.sessionLifecycle!({
          type: 'registered',
          sessionId: 'owned-session',
          workspaceCwd: registry.primary.workspaceCwd,
          reason: 'spawn',
        });
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          trusted === true,
        );
        const resolveOwner = vi.spyOn(registry, 'resolveLiveSessionOwner');
        resolveOwner.mockReturnValue({
          kind: 'found',
          runtime: { ...registry.primary, bridge: fakeBridge(), trusted: true },
        });
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          false,
        );
        resolveOwner.mockRestore();
        registry.primaryEntry.current!.guard.close();
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          false,
        );
      } finally {
        createBridge.mockRestore();
      }
    },
  );

  function makeInjectedWorkspaceRuntime() {
    const bridge = fakeBridge();
    const fsFactory = {
      forRequest: vi.fn(() => ({ marker: 'registry-fs' })),
    } as unknown as WorkspaceFileSystemFactory;
    const clientMcpSenderRegistry = new ClientMcpSenderRegistry();
    return {
      workspaceId: 'ws-registry',
      workspaceCwd: '/work/registry-primary',
      sessionRuntimeBaseDir: path.join(
        serverTestEnvironmentRoot,
        'registry-runtime',
      ),
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge,
      workspaceService: {} as DaemonWorkspaceService,
      routeFileSystemFactory: fsFactory,
      clientMcpSenderRegistry,
    } satisfies WorkspaceRuntime;
  }

  it('parks a single-workspace registry on app.locals for the canonical primary workspace', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const locals = app.locals as {
      boundWorkspace?: string;
      workspaceRegistry?: WorkspaceRegistry;
    };

    expect(locals.workspaceRegistry).toBeDefined();
    expect(locals.workspaceRegistry!.primary.workspaceCwd).toBe(
      locals.boundWorkspace,
    );
    expect(locals.workspaceRegistry!.primary.workspaceId).toMatch(
      /^[a-f0-9]{16}$/,
    );
    expect(locals.workspaceRegistry!.primary.primary).toBe(true);
    expect(locals.workspaceRegistry!.primary.trusted).toBe(false);
    expect(locals.workspaceRegistry!.primary.env).toEqual(
      expect.objectContaining({
        mode: 'parent-process',
        overlayKeys: [],
      }),
    );
    expect(locals.workspaceRegistry!.list()).toEqual([
      locals.workspaceRegistry!.primary,
    ]);

    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0')
      .expect(200);
    expect(res.body.workspaceCwd).toBe(
      locals.workspaceRegistry!.primary.workspaceCwd,
    );
  });

  it('parks a default WorkspaceFileSystemFactory on app.locals when none is injected', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const fsFactory = (
      app.locals as {
        fsFactory?: { forRequest: (ctx: { route: string }) => unknown };
      }
    ).fsFactory;
    expect(fsFactory).toBeDefined();
    expect(typeof fsFactory!.forRequest).toBe('function');
    // The factory is functional — it can build a per-request boundary.
    const fs = fsFactory!.forRequest({ route: 'TEST /op' });
    expect(fs).toBeDefined();
  });

  it('uses the injected fsFactory verbatim when supplied', async () => {
    const sentinel = { forRequest: vi.fn(() => ({ marker: 'injected' })) };
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { fsFactory: sentinel as any },
    );
    const locals = app.locals as {
      fsFactory?: unknown;
      workspaceRegistry?: WorkspaceRegistry;
    };
    expect(locals.fsFactory).toBe(sentinel);
    expect(locals.workspaceRegistry!.primary.routeFileSystemFactory).toBe(
      sentinel,
    );
  });

  it('threads production-style primary trust into the default runtime metadata', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { primaryWorkspaceTrusted: true } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(locals.workspaceRegistry!.primary.trusted).toBe(true);
  });

  it('threads primary runtime env metadata into the default registry runtime', async () => {
    const primaryRuntimeEnv = {
      mode: 'runtime-overlay',
      overlayKeys: ['OPENAI_API_KEY'],
      envFilePaths: [],
      effectiveEnv: { OPENAI_API_KEY: 'runtime-key' },
    } as const;
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { primaryRuntimeEnv } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(locals.workspaceRegistry!.primary.env).toBe(primaryRuntimeEnv);
  });

  it('uses an injected workspace registry as the primary runtime source', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/ignored',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { workspaceRegistry: registry } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as {
      boundWorkspace?: string;
      fsFactory?: unknown;
      workspaceRegistry?: WorkspaceRegistry;
    };

    expect(locals.workspaceRegistry).toBe(registry);
    expect(locals.boundWorkspace).toBe('/work/registry-primary');
    expect(locals.fsFactory).toBe(runtime.routeFileSystemFactory);

    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0')
      .expect(200);
    expect(res.body.workspaceCwd).toBe('/work/registry-primary');
    expect(res.body.features).toContain('workspace_reload');
  });

  it('resolves the primary filesystem factory from the active hot-reload generation', () => {
    const first = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([first]);
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: first.workspaceCwd,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      {
        workspaceRegistry: registry,
        workspaceTrustHotReloadAvailable: true,
        getSessionBridges: () =>
          registry.listManaged().map((runtime) => runtime.bridge),
      } as Parameters<typeof createServeApp>[2],
    );
    const nextForRequest = vi.fn(() => ({ marker: 'next-fs' }));
    const next = {
      ...first,
      bridge: fakeBridge(),
      workspaceService: {} as DaemonWorkspaceService,
      routeFileSystemFactory: {
        forRequest: nextForRequest,
      } as unknown as WorkspaceFileSystemFactory,
    } satisfies WorkspaceRuntime;

    expect(registry.beginReplacement(registry.primaryEntry, 'policy-2')).toBe(
      true,
    );
    registry.activateReplacement(registry.primaryEntry, next, 'policy-2');
    const liveFactory = (
      app.locals as { fsFactory: WorkspaceFileSystemFactory }
    ).fsFactory;

    expect(liveFactory.forRequest({ route: 'TEST /next' })).toEqual({
      marker: 'next-fs',
    });
    expect(nextForRequest).toHaveBeenCalledOnce();
  });

  it('accepts matching runtime deps when a workspace registry is injected', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: runtime.bridge,
          workspace: runtime.workspaceService,
          fsFactory: runtime.routeFileSystemFactory,
          clientMcpSenderRegistry: runtime.clientMcpSenderRegistry,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).not.toThrow();
  });

  it('requires the Voice coordinator paired with runtime removal', async () => {
    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/bound',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRuntimeRemoval: {},
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(/workspaceRuntimeRemoval requires.*voiceCoordinator/);
  });

  it('requires a live bridge provider when runtime generations can change', async () => {
    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/bound',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceTrustHotReloadAvailable: true,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(/requires deps\.getSessionBridges/);
  });

  it('uses the injected registry sender when client-MCP over WS is enabled', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() => {
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
          clientMcpOverWs: true,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: runtime.bridge,
        } as Parameters<typeof createServeApp>[2],
      );
    }).not.toThrow();

    const provider = createClientMcpServerProvider(
      runtime.clientMcpSenderRegistry,
      runtime.bridge,
      'connA',
    );
    const sendSdkMcpMessage: Parameters<
      typeof provider.registerClientMcpServer
    >[1] = vi.fn(async (_serverName, message) => message);

    await expect(
      provider.registerClientMcpServer('chrome-tools', sendSdkMcpMessage),
    ).resolves.toEqual({ toolCount: 3 });

    expect(runtime.clientMcpSenderRegistry.serverNames()).toEqual([
      'chrome-tools',
    ]);
    expect(runtime.bridge.addRuntimeMcpServerCalls).toHaveLength(1);
    expect(runtime.bridge.addRuntimeMcpServerCalls[0]).toMatchObject({
      name: 'chrome-tools',
      originatorClientId: 'connA',
    });

    const payload = { jsonrpc: '2.0', id: 1, method: 'ping' } as const;
    const sender = runtime.clientMcpSenderRegistry.lookup('chrome-tools');
    expect(sender).toBeDefined();
    await expect(sender!(payload)).resolves.toEqual(payload);
    expect(sendSdkMcpMessage).toHaveBeenCalledWith('chrome-tools', payload);

    await provider.unregisterClientMcpServer('chrome-tools');
    expect(runtime.clientMcpSenderRegistry.serverNames()).toEqual([]);
    expect(runtime.bridge.removeRuntimeMcpServerCalls).toEqual([
      { name: 'chrome-tools', originatorClientId: 'connA' },
    ]);
  });

  it('rejects conflicting runtime deps when a workspace registry is injected', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          boundWorkspace: '/work/other',
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.boundWorkspace: .*registry primary cwd="\/work\/registry-primary".*workspaceId="ws-registry".*deps\.boundWorkspace="\/work\/other"/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: fakeBridge(),
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.bridge: .*workspaceId="ws-registry".*deps\.bridge is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          workspace: {} as DaemonWorkspaceService,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.workspace: .*workspaceId="ws-registry".*deps\.workspace is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          fsFactory: {
            forRequest: vi.fn(() => ({ marker: 'other-fs' })),
          } as unknown as WorkspaceFileSystemFactory,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.fsFactory: .*workspaceId="ws-registry".*deps\.fsFactory is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          clientMcpSenderRegistry: {},
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.clientMcpSenderRegistry: .*workspaceId="ws-registry".*deps\.clientMcpSenderRegistry is a different object/,
    );
  });

  it('passes custom ignore files through resolveBridgeFsFactory', async () => {
    const { resolveBridgeFsFactory } = await import('./server.js');
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-fs-ignore-'),
    );
    try {
      await fsp.writeFile(path.join(tmp, '.cursorignore'), 'secret.txt\n');
      await fsp.writeFile(path.join(tmp, '.agentignore'), 'agent.txt\n');
      await fsp.writeFile(path.join(tmp, 'secret.txt'), 'secret');
      await fsp.writeFile(path.join(tmp, 'agent.txt'), 'agent');

      const factory = resolveBridgeFsFactory({
        boundWorkspaces: [tmp],
        trusted: true,
        customIgnoreFiles: ['.cursorignore'],
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      const root = await fs.resolve('.', 'list');
      const entries = await fs.list(root, { includeIgnored: true });

      expect(
        entries.find((entry) => entry.name === 'secret.txt')?.ignored,
      ).toBe(true);
      expect(entries.find((entry) => entry.name === 'agent.txt')?.ignored).toBe(
        false,
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('default fsFactory is built with trusted=false (writes refused)', async () => {
    const { isFsError } = await import('./fs/index.js');
    const os = await import('node:os');
    const tmp = await import('node:fs').then((m) =>
      m.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-default-trust-')),
    );
    try {
      const app = createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: tmp,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
      );
      type FsCtx = { route: string };
      type WfsLite = {
        resolve: (input: string, intent: 'write') => Promise<string>;
        writeText: (p: string, content: string) => Promise<void>;
      };
      const fsFactory = (
        app.locals as {
          fsFactory?: { forRequest: (ctx: FsCtx) => WfsLite };
        }
      ).fsFactory;
      expect(fsFactory).toBeDefined();
      const fs = fsFactory!.forRequest({ route: 'TEST /op' });
      // Resolve a write target inside the workspace; the resolve
      // succeeds but writeText must throw `untrusted_workspace` —
      // that's the safe-default behavior the strict-default factory
      // exists to enforce.
      const resolved = await fs.resolve('child.txt', 'write');
      const err = await fs.writeText(resolved, 'x').catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    } finally {
      await import('node:fs').then((m) =>
        m.promises.rm(tmp, { recursive: true, force: true }),
      );
    }
  });
});
