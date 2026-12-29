/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  buildDaemonStatusResponse,
  parseDaemonStatusQuery,
  type BuildDaemonStatusOptions,
} from './daemon-status.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { createBootstrapServeApp } from './run-qwen-serve.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { DaemonWorkspaceService } from './workspace-service/index.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { ChannelWorkerSupervisor } from './channel-worker-supervisor.js';
import {
  BASE_BRIDGE_SNAPSHOT,
  makeOptions,
  okStatus,
} from './daemon-status.test-helpers.js';

const PRIMARY_ID = 'ws-primary';
const SECONDARY_ID = 'ws-secondary';
const SECONDARY_CWD = '/work/secondary';
const TARGET_HOOK_ENV = { TARGET_HOOK_MARKER: 'secondary-only' };

function makeRuntime(
  overrides: Partial<WorkspaceRuntime> & {
    workspaceService?: DaemonWorkspaceService;
  } = {},
): WorkspaceRuntime {
  const workspaceCwd = overrides.workspaceCwd ?? SECONDARY_CWD;
  return {
    workspaceId: SECONDARY_ID,
    workspaceCwd,
    sessionRuntimeBaseDir: `/runtime/${overrides.workspaceId ?? SECONDARY_ID}`,
    displayName: 'Secondary',
    primary: false,
    trusted: true,
    env: {
      mode: 'runtime-overlay',
      overlayKeys: [],
      effectiveEnv: TARGET_HOOK_ENV,
    },
    bridge: {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      getWorkspaceToolsStatus: async () =>
        okStatus({ workspaceCwd, tools: [{ name: 'secondary-tool' }] }),
      liveChannelCount: 1,
      isChannelLive: () => true,
    } as unknown as AcpSessionBridge,
    workspaceService: {
      getWorkspaceMcpStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          servers: [{ name: 'secondary-mcp' }],
        }),
      getWorkspaceSkillsStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          skills: [{ name: 'secondary-skill' }],
        }),
      getWorkspaceProvidersStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          providers: [{ id: 'secondary-provider' }],
        }),
      getWorkspaceEnvStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          cells: [{ key: 'TARGET' }],
        }),
      getWorkspacePreflightStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          cells: [{ key: 'target-preflight' }],
        }),
      getWorkspaceHooksStatus: async (
        ctx: { workspaceCwd: string },
        opts?: { environment?: NodeJS.ProcessEnv },
      ) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          hooks: [],
          events: {},
          environmentMarker: opts?.environment?.['TARGET_HOOK_MARKER'] ?? null,
        }),
      getWorkspaceExtensionsStatus: async (ctx: { workspaceCwd: string }) =>
        okStatus({
          workspaceCwd: ctx.workspaceCwd,
          extensions: [{ id: 'secondary-extension' }],
        }),
    } as unknown as DaemonWorkspaceService,
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
    ...overrides,
  };
}

function makeEntry(
  runtime: WorkspaceRuntime,
  overrides: Partial<WorkspaceEntry> = {},
): WorkspaceEntry {
  return {
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    displayName: runtime.displayName,
    primary: runtime.primary,
    removable: !runtime.primary,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    current: {
      generationId: 1,
      policyRevision: 'rev',
      runtime,
      guard: {
        closed: false,
        assertOpen: () => {},
        close: () => {},
      },
    },
    configuredRevision: 'rev',
    appliedRevision: 'rev',
    ...overrides,
  };
}

function makeRegistry(entries: WorkspaceEntry[]): WorkspaceRegistry {
  const managedById = new Map(
    entries.map((entry) => [entry.workspaceId, entry]),
  );
  const publicEntries = () => entries.filter((entry) => !entry.internal);
  const activeRuntimes = (list: WorkspaceEntry[]) =>
    list
      .filter((entry) => entry.state === 'active' && entry.current)
      .map((entry) => entry.current!.runtime);
  const primaryEntry = entries.find((entry) => entry.primary)!;
  return {
    primary: primaryEntry.current!.runtime,
    primaryEntry,
    list: () => activeRuntimes(publicEntries()),
    listEntries: publicEntries,
    listAll: () => activeRuntimes(entries),
    listAllEntries: () => entries,
    getEntryByWorkspaceCwd: (cwd: string) =>
      publicEntries().find((entry) => entry.workspaceCwd === cwd),
    getEntryByWorkspaceId: (id: string) =>
      publicEntries().find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getManagedEntryByWorkspaceId: (id: string) => managedById.get(id),
    getByWorkspaceCwd: (cwd: string) =>
      activeRuntimes(publicEntries()).find(
        (runtime) => runtime.workspaceCwd === cwd,
      ),
    getByWorkspaceId: (id: string) =>
      activeRuntimes(publicEntries()).find(
        (runtime) => runtime.workspaceId === id,
      ),
    resolveWorkspaceCwd: (cwd: string | undefined) =>
      cwd
        ? activeRuntimes(publicEntries()).find(
            (runtime) => runtime.workspaceCwd === cwd,
          )
        : undefined,
    listManaged: () => activeRuntimes(entries),
    getManagedByWorkspaceCwd: (cwd: string) =>
      activeRuntimes(entries).find((runtime) => runtime.workspaceCwd === cwd),
    getManagedByWorkspaceId: (id: string) =>
      activeRuntimes(entries).find((runtime) => runtime.workspaceId === id),
  } as unknown as WorkspaceRegistry;
}

function makeRouteDeps(
  options: BuildDaemonStatusOptions,
  registry: WorkspaceRegistry,
) {
  return {
    opts: options.opts,
    boundWorkspace: options.boundWorkspace,
    bridge: options.bridge,
    workspaceRegistry: registry,
    workspace: options.workspace,
    getAcpHandle: () => undefined,
    getRateLimiter: () => undefined,
    getRestSseActive: options.getRestSseActive,
    getStreamOccupancy: options.getStreamOccupancy,
    currentServeFeatures: () => [],
    getSupportedDeviceFlowProviders: () => [],
    deviceFlowRegistry: options.deviceFlowRegistry,
    sessionShellCommandEnabled: false,
  } as Parameters<typeof registerDaemonStatusRoutes>[1];
}

function makeApp(
  options: BuildDaemonStatusOptions,
  registry: WorkspaceRegistry,
) {
  const app = express();
  registerDaemonStatusRoutes(app, makeRouteDeps(options, registry));
  return app;
}

function bootstrapInput() {
  const daemonLog = {
    getStatus: () => ({
      runId: 'run-test',
      mode: 'stable',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    getDaemonId: () => undefined,
    getLogPath: () => undefined,
    warn: () => {},
  } as unknown as DaemonLogger;
  return {
    opts: {
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      workspace: '/work/bootstrap',
      maxRegisteredWorkspaces: 1,
      eventRingMaxBytes: 8 * 1024 * 1024,
    },
    getPort: () => 0,
    boundWorkspace: '/work/bootstrap',
    hostCapabilities: {
      nativeDirectoryPickerAvailable: false,
      localPathOpenAvailable: false,
      localTerminalOpenAvailable: false,
    },
    startup: {
      processStartedAt: '2026-12-10T08:00:00.000Z',
      preheat: { status: 'not_scheduled' },
    },
    daemonLog,
    qwenCodeVersion: 'test',
    sessionShellCommandEnabled: false,
    sessionArtifactsPersistenceAvailable: false,
    workspaceRuntimeAvailable: true,
    currentSessionSchedulingAvailable: true,
    getWorkspaceGenerationOptionsAvailable: async () => false,
    permissionPolicy: undefined,
    multiWorkspaceCapabilitiesRequireRuntime: false,
    getRuntimeError: () => undefined,
    getChannelWorkerSnapshot: () =>
      ({
        enabled: false,
        state: 'disabled',
        channels: [],
      }) as unknown as ReturnType<ChannelWorkerSupervisor['snapshot']>,
    getChannelWorkerSnapshots: () => [],
    getChannelRestoreFailures: () => [],
  } as Parameters<typeof createBootstrapServeApp>[0];
}

describe('parseDaemonStatusQuery workspace selector', () => {
  it('accepts workspace only with detail=full and preserves the no-workspace shape', () => {
    expect(parseDaemonStatusQuery({ detail: 'full' })).toEqual({
      ok: true,
      detail: 'full',
      includeMetrics: true,
    });
    expect(
      parseDaemonStatusQuery({
        detail: 'full',
        workspace: ` ${SECONDARY_ID} `,
      }),
    ).toEqual({
      ok: true,
      detail: 'full',
      includeMetrics: true,
      workspace: SECONDARY_ID,
    });
  });

  it.each([
    [{ workspace: SECONDARY_ID }, 'workspace_requires_full_detail'],
    [
      { detail: 'summary', workspace: SECONDARY_ID },
      'workspace_requires_full_detail',
    ],
    [
      { detail: 'health', workspace: SECONDARY_ID },
      'workspace_requires_full_detail',
    ],
    [{ detail: 'full', workspace: '' }, 'invalid_workspace'],
    [{ detail: 'full', workspace: '   ' }, 'invalid_workspace'],
    [{ detail: 'full', workspace: ['a', 'b'] }, 'invalid_workspace'],
  ] as const)('rejects %j with %s', (query, code) => {
    const parsed = parseDaemonStatusQuery(query);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.code).toBe(code);
  });
});

describe('buildDaemonStatusResponse workspaceTarget', () => {
  it('collects all workspace diagnostics from the target runtime, never primary', async () => {
    const target = makeRuntime();
    const options = makeOptions();
    const primaryBridgeSpy = vi.spyOn(
      options.bridge,
      'getWorkspaceToolsStatus',
    );
    const primaryMcpSpy = vi.spyOn(options.workspace, 'getWorkspaceMcpStatus');

    const response = await buildDaemonStatusResponse('full', {
      ...options,
      workspaceRegistry: makeRegistry([
        makeEntry(
          makeRuntime({
            workspaceId: PRIMARY_ID,
            workspaceCwd: '/work/primary',
            primary: true,
            displayName: 'Primary',
            env: {
              mode: 'runtime-overlay',
              overlayKeys: [],
              effectiveEnv: { PRIMARY_HOOK_MARKER: 'primary-only' },
            },
          }),
        ),
      ]),
      workspaceTarget: target,
    });
    const full = response.full!;
    expect(full.workspaceTarget).toEqual({
      id: SECONDARY_ID,
      cwd: SECONDARY_CWD,
      displayName: 'Secondary',
      primary: false,
    });
    for (const key of [
      'mcp',
      'skills',
      'tools',
      'providers',
      'env',
      'preflight',
      'hooks',
      'extensions',
    ]) {
      const section = full.workspace[key]!;
      expect(section.status).toBe('ok');
      expect(section.data).toMatchObject({ workspaceCwd: SECONDARY_CWD });
    }
    expect(JSON.stringify(full.workspace['tools'])).toContain('secondary-tool');
    expect(JSON.stringify(full.workspace['hooks'])).toContain('secondary-only');
    expect(JSON.stringify(full.workspace['hooks'])).not.toContain(
      'primary-only',
    );
    expect(primaryBridgeSpy).not.toHaveBeenCalled();
    expect(primaryMcpSpy).not.toHaveBeenCalled();
  });

  it('omits workspaceTarget and uses primary for a default full read', async () => {
    const options = makeOptions();
    const response = await buildDaemonStatusResponse('full', options);
    expect(response.full).toBeDefined();
    expect(response.full!.workspaceTarget).toBeUndefined();
  });
});

describe('GET /daemon/status?detail=full&workspace=', () => {
  it('returns the target workspace diagnostics for an active trusted selector', async () => {
    const primary = makeRuntime({
      workspaceId: PRIMARY_ID,
      workspaceCwd: '/work/primary',
      primary: true,
      displayName: 'Primary',
      trusted: true,
    });
    const secondary = makeRuntime();
    const registry = makeRegistry([
      makeEntry(primary),
      makeEntry(secondary, { displayName: 'Secondary' }),
    ]);
    const app = makeApp(makeOptions(), registry);

    const res = await request(app).get(
      `/daemon/status?detail=full&workspace=${SECONDARY_ID}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.full.workspaceTarget).toEqual({
      id: SECONDARY_ID,
      cwd: SECONDARY_CWD,
      displayName: 'Secondary',
      primary: false,
    });
    expect(JSON.stringify(res.body.full.workspace.mcp)).toContain(
      'secondary-mcp',
    );
    expect(JSON.stringify(res.body.full.workspace.tools)).toContain(
      'secondary-tool',
    );
    expect(JSON.stringify(res.body.full.workspace.hooks)).toContain(
      'secondary-only',
    );
  });

  it('accepts an absolute path selector for an active trusted workspace', async () => {
    const primary = makeRuntime({
      workspaceId: PRIMARY_ID,
      workspaceCwd: '/work/primary',
      primary: true,
      trusted: true,
    });
    const app = makeApp(
      makeOptions(),
      makeRegistry([makeEntry(primary), makeEntry(makeRuntime())]),
    );
    const res = await request(app).get(
      `/daemon/status?detail=full&workspace=${encodeURIComponent(SECONDARY_CWD)}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.full.workspaceTarget).toEqual({
      id: SECONDARY_ID,
      cwd: SECONDARY_CWD,
      displayName: 'Secondary',
      primary: false,
    });
    expect(JSON.stringify(res.body.full.workspace.tools)).toContain(
      'secondary-tool',
    );
  });

  it('defaults to primary without a workspace query and adds no workspaceTarget', async () => {
    const primary = makeRuntime({
      workspaceId: PRIMARY_ID,
      workspaceCwd: '/work/primary',
      primary: true,
      trusted: true,
    });
    const app = makeApp(
      makeOptions(),
      makeRegistry([makeEntry(primary), makeEntry(makeRuntime())]),
    );
    const res = await request(app).get('/daemon/status?detail=full');
    expect(res.status).toBe(200);
    expect(res.body.full.workspaceTarget).toBeUndefined();
  });

  it('rejects workspace on non-full detail with 400 workspace_requires_full_detail', async () => {
    const primary = makeRuntime({ primary: true, workspaceId: PRIMARY_ID });
    const app = makeApp(makeOptions(), makeRegistry([makeEntry(primary)]));
    for (const path of [
      `/daemon/status?detail=summary&workspace=${SECONDARY_ID}`,
      `/daemon/status?workspace=${SECONDARY_ID}`,
      `/daemon/status?detail=health&workspace=${SECONDARY_ID}`,
    ]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('workspace_requires_full_detail');
    }
  });

  it('rejects empty workspace with 400 invalid_workspace', async () => {
    const primary = makeRuntime({ primary: true, workspaceId: PRIMARY_ID });
    const app = makeApp(makeOptions(), makeRegistry([makeEntry(primary)]));
    const res = await request(app).get('/daemon/status?detail=full&workspace=');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_workspace');
  });

  it('fails closed with 404 workspace_not_found for unknown, removed, and internal selectors', async () => {
    const primary = makeRuntime({
      workspaceId: PRIMARY_ID,
      workspaceCwd: '/work/primary',
      primary: true,
    });
    const internal = makeRuntime({
      workspaceId: 'ws-internal',
      workspaceCwd: '/internal/workspace',
      displayName: 'Internal',
    });
    const registry = makeRegistry([
      makeEntry(primary),
      makeEntry(internal, { internal: true }),
    ]);
    const app = makeApp(makeOptions(), registry);
    for (const selector of [
      'ws-unknown',
      'ws-removed',
      'ws-internal',
      '/internal/workspace',
    ]) {
      const res = await request(app).get(
        `/daemon/status?detail=full&workspace=${encodeURIComponent(selector)}`,
      );
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('workspace_not_found');
      expect(res.body.full).toBeUndefined();
    }
  });

  it('fails closed with 403 for an untrusted workspace', async () => {
    const primary = makeRuntime({ workspaceId: PRIMARY_ID, primary: true });
    const untrusted = makeRuntime({
      trusted: false,
      displayName: 'Untrusted',
    });
    const app = makeApp(
      makeOptions(),
      makeRegistry([makeEntry(primary), makeEntry(untrusted)]),
    );
    const res = await request(app).get(
      `/daemon/status?detail=full&workspace=${SECONDARY_ID}`,
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(res.body.workspaceId).toBe(SECONDARY_ID);
  });

  it('fails closed with 409 for draining, transitioning, blocked, and removed entries', async () => {
    const primary = makeRuntime({ workspaceId: PRIMARY_ID, primary: true });
    for (const state of [
      'draining',
      'transitioning',
      'blocked',
      'removed',
    ] as const) {
      const entry = makeEntry(makeRuntime(), { state });
      const app = makeApp(
        makeOptions(),
        makeRegistry([makeEntry(primary), entry]),
      );
      const res = await request(app).get(
        `/daemon/status?detail=full&workspace=${SECONDARY_ID}`,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('workspace_not_active');
      expect(res.body.state).toBe(state);
    }
  });

  it('fails closed with 409 when an active entry generation guard is already closed', async () => {
    const primary = makeRuntime({ workspaceId: PRIMARY_ID, primary: true });
    const active = makeEntry(makeRuntime());
    const closed = {
      ...active,
      current: {
        ...active.current!,
        guard: { ...active.current!.guard, closed: true },
      },
    } as typeof active;
    const app = makeApp(
      makeOptions(),
      makeRegistry([makeEntry(primary), closed]),
    );
    const res = await request(app).get(
      `/daemon/status?detail=full&workspace=${SECONDARY_ID}`,
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_not_active');
    expect(res.body.full).toBeUndefined();
  });
});

describe('bootstrap /daemon/status workspace fail-closed', () => {
  it('rejects workspace diagnostics while the runtime is not ready', async () => {
    const app = createBootstrapServeApp(bootstrapInput());
    const res = await request(app)
      .get(`/daemon/status?detail=full&workspace=${SECONDARY_ID}`)
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(res.body.full).toBeUndefined();
  });

  it('rejects workspace on non-full bootstrap detail with 400', async () => {
    const app = createBootstrapServeApp(bootstrapInput());
    const res = await request(app)
      .get(`/daemon/status?detail=summary&workspace=${SECONDARY_ID}`)
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_requires_full_detail');
  });
});
