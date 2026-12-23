/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRegistry,
  createWorkspaceSessionOwnerIndex,
} from '../workspace-registry.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';

const telemetryMocks = vi.hoisted(() => ({
  setDaemonTelemetryWorkspace: vi.fn(),
}));

vi.mock('../server/telemetry.js', () => telemetryMocks);

import { requireSessionRuntime } from './session-runtime.js';

function runtime(
  workspaceCwd: string,
  opts: { primary?: boolean; trusted?: boolean } = {},
): WorkspaceRuntime {
  return {
    workspaceCwd,
    workspaceId: workspaceCwd.split('/').at(-1) ?? workspaceCwd,
    primary: opts.primary === true,
    trusted: opts.trusted !== false,
  } as WorkspaceRuntime;
}

function response(): Response {
  const res = {
    statusCode: 200,
    status: vi.fn((statusCode: number) => {
      res.statusCode = statusCode;
      return res;
    }),
    set: vi.fn(() => res),
    json: vi.fn(() => res),
  };
  return res as unknown as Response;
}

function registry(opts: {
  primary: WorkspaceRuntime;
  runtimes: WorkspaceRuntime[];
  resolution:
    | { kind: 'found'; runtime: WorkspaceRuntime }
    | { kind: 'not_found' }
    | { kind: 'ambiguous'; runtimes: WorkspaceRuntime[] };
}): {
  registry: WorkspaceRegistry;
  resolveLiveSessionOwner: ReturnType<typeof vi.fn>;
} {
  const resolveLiveSessionOwner = vi.fn(() => opts.resolution);
  const workspaceRegistry = createWorkspaceRegistry(opts.runtimes);
  vi.spyOn(workspaceRegistry, 'resolveLiveSessionOwner').mockImplementation(
    resolveLiveSessionOwner,
  );
  return {
    registry: workspaceRegistry,
    resolveLiveSessionOwner,
  };
}

describe('requireSessionRuntime telemetry attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports unavailable during ordinary owner teardown and not found only after completion', () => {
    const ownerIndex = createWorkspaceSessionOwnerIndex();
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const unaffected = runtime('/workspace/other');
    for (const candidate of [primary, secondary, unaffected]) {
      Object.assign(candidate, {
        bridge: {
          getSessionSummary: (sessionId: string) => {
            if (sessionId !== candidate.workspaceId)
              throw new SessionNotFoundError(sessionId);
            return { sessionId, workspaceCwd: candidate.workspaceCwd };
          },
        },
      });
      ownerIndex.register(candidate.workspaceId, candidate.workspaceCwd);
    }
    const workspaceRegistry = createWorkspaceRegistry(
      [primary, secondary, unaffected],
      {
        sessionOwnerIndex: ownerIndex,
        scanUnindexedOwners: false,
      },
    );
    const route = (sessionId = 'secondary') => {
      const res = response();
      const resolved = requireSessionRuntime({
        sessionId,
        route: 'DELETE /session/:id',
        res,
        workspaceRegistry,
      });
      return { res, resolved };
    };
    expect(route().resolved).toBe(secondary);
    workspaceRegistry.beginDrain(secondary);
    expect(route().res.statusCode).toBe(503);
    workspaceRegistry.cancelDrain(secondary);
    expect(route().resolved).toBe(secondary);

    workspaceRegistry.beginDrain(secondary);
    workspaceRegistry.commitDrain(secondary);
    ownerIndex.handleBridgeSessionLifecycle({
      type: 'removed',
      sessionId: 'secondary',
      workspaceCwd: secondary.workspaceCwd,
    });
    const closing = route();
    expect(closing.resolved).toBeUndefined();
    expect(closing.res.statusCode).toBe(503);
    expect(closing.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'workspace_runtime_unavailable' }),
    );
    expect(route('other').resolved).toBe(unaffected);

    workspaceRegistry.completeDrain(secondary);
    const stopped = route();
    expect(stopped.resolved).toBeUndefined();
    expect(stopped.res.statusCode).toBe(404);
    expect(stopped.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'session_not_found' }),
    );
  });

  it('publishes the primary runtime without scanning in single-workspace mode', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const setup = registry({
      primary,
      runtimes: [primary],
      resolution: { kind: 'not_found' },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-1',
        route: 'POST /session/:id/prompt',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBe(primary);
    expect(setup.resolveLiveSessionOwner).not.toHaveBeenCalled();
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/primary',
    );
  });

  it.each([
    'GET /session/:id/rewind/snapshots',
    'POST /session/:id/shell',
    'POST /session/:id/prompt',
  ])('publishes a uniquely resolved secondary runtime once for %s', (route) => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'found', runtime: secondary },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-2',
        route,
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBe(secondary);
    expect(setup.resolveLiveSessionOwner).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledOnce();
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/secondary',
    );
  });

  it('publishes an untrusted unique runtime before rejecting it', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/untrusted', { trusted: false });
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'found', runtime: secondary },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-3',
        route: 'GET /session/:id/events',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/untrusted',
    );
  });

  it.each([
    [{ kind: 'not_found' } as const, 404],
    [
      {
        kind: 'ambiguous',
        runtimes: [] as WorkspaceRuntime[],
      } as const,
      500,
    ],
  ])(
    'does not publish unresolved ownership for %o',
    (resolution, statusCode) => {
      const primary = runtime('/workspace/primary', { primary: true });
      const secondary = runtime('/workspace/secondary');
      const setup = registry({
        primary,
        runtimes: [primary, secondary],
        resolution,
      });
      const res = response();

      expect(
        requireSessionRuntime({
          sessionId: 'missing',
          route: 'POST /session/:id/rewind',
          res,
          workspaceRegistry: setup.registry,
        }),
      ).toBeUndefined();
      expect(res.statusCode).toBe(statusCode);
      expect(telemetryMocks.setDaemonTelemetryWorkspace).not.toHaveBeenCalled();
    },
  );

  it('redacts internal workspace ids from ambiguous ownership responses', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const internal = {
      ...runtime('/workspace/conversations'),
      provenance: 'live-conversation' as const,
    };
    const setup = registry({
      primary,
      runtimes: [primary, internal],
      resolution: { kind: 'ambiguous', runtimes: [primary, internal] },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'duplicate-session',
        route: 'GET /session/:id/events',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ambiguous_session_owner',
        sessionId: 'duplicate-session',
      }),
    );
    expect(vi.mocked(res.json).mock.calls[0]?.[0]).not.toHaveProperty(
      'workspaceIds',
    );
  });

  it('reports an unavailable primary while an internal runtime is registered', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const internal = {
      ...runtime('/workspace/conversations'),
      provenance: 'live-conversation' as const,
    };
    const setup = registry({
      primary,
      runtimes: [primary, internal],
      resolution: { kind: 'not_found' },
    });
    expect(
      setup.registry.beginReplacement(setup.registry.primaryEntry, 'next'),
    ).toBe(true);
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'primary-session',
        route: 'POST /session/:id/prompt',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(503);
    expect(res.set).toHaveBeenCalledWith('Retry-After', '1');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'workspace_runtime_unavailable' }),
    );
  });

  it('keeps ordinary workspace ids in ambiguous ownership responses', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'ambiguous', runtimes: [primary, secondary] },
    });
    const res = response();

    requireSessionRuntime({
      sessionId: 'duplicate-session',
      route: 'GET /session/:id/events',
      res,
      workspaceRegistry: setup.registry,
    });

    expect(vi.mocked(res.json).mock.calls[0]?.[0]).toMatchObject({
      workspaceIds: ['primary', 'secondary'],
    });
  });

  it('forwards details to daemonLog on ambiguous ownership', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'ambiguous', runtimes: [primary, secondary] },
    });
    const res = response();
    const daemonLog = { warn: vi.fn() };

    requireSessionRuntime({
      sessionId: 'duplicate-session',
      route: 'POST /session/:id/title/suggest',
      res,
      workspaceRegistry: setup.registry,
      daemonLog: daemonLog as unknown as Parameters<
        typeof requireSessionRuntime
      >[0]['daemonLog'],
      details: { origin: 'test-detail' },
    });

    expect(daemonLog.warn).toHaveBeenCalledWith(
      'session routing failed',
      expect.objectContaining({
        resolutionKind: 'ambiguous',
        origin: 'test-detail',
      }),
    );
  });

  it('falls back to primary runtime on multi-workspace not_found when allowPersistedPrimaryFallback is true', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'not_found' },
    });
    const res = response();

    const resolved = requireSessionRuntime({
      sessionId: 'cold-primary-session',
      route: 'POST /session/:id/title/suggest',
      res,
      workspaceRegistry: setup.registry,
      allowPersistedPrimaryFallback: true,
    });

    expect(resolved).toBe(primary);
    expect(res.statusCode).toBe(200);
  });
});
