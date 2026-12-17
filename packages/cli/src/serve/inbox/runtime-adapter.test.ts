/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { InboxModelRoute } from './conversation-model.js';
import type { InboxEvent } from './events.js';
import {
  computePrEventId,
  createInboxRuntimeExecutorDeps,
  createInboxRuntimeInspector,
  resolveInboxAuditFilePath,
  resolveInboxFastModelId,
} from './runtime-adapter.js';

function makeRoute(
  protocol: InboxModelRoute['protocol'],
  model: string,
  endpoint: string,
  id = `${model}(${protocol})`,
): InboxModelRoute {
  return {
    id,
    label: model,
    model,
    protocol,
    endpoint,
    apiKey: 'secret',
  };
}

function makeSummary(
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    sessionId: 'sess-1',
    workspaceCwd: '/ws/a',
    createdAt: '2026-12-17T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    pendingPromptCount: 0,
    activeWorkState: 'idle',
    hasRunningBackgroundTasks: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    pendingInteractionCount: 0,
    hasTurnError: false,
    ...overrides,
  };
}

function makeRuntime(
  overrides: {
    workspaceId?: string;
    workspaceCwd?: string;
    trusted?: boolean;
    primary?: boolean;
    provenance?: WorkspaceRuntime['provenance'];
    sessions?: BridgeSessionSummary[];
    bridge?: Partial<AcpSessionBridge>;
    generationGuard?: WorkspaceRuntime['generationGuard'];
  } = {},
): WorkspaceRuntime {
  const workspaceId = overrides.workspaceId ?? 'ws-a';
  const workspaceCwd = overrides.workspaceCwd ?? '/ws/a';
  const sessions = overrides.sessions ?? [makeSummary({ workspaceCwd })];
  const bridge = {
    listWorkspaceSessions: vi.fn(() => sessions),
    getSessionLastEventId: vi.fn(() => 7),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    sendPrompt: vi.fn(
      (_sessionId, _req, _sig, opts?: { onPromptAdmitted?: () => void }) => {
        opts?.onPromptAdmitted?.();
        return Promise.resolve({ stopReason: 'end_turn' as const });
      },
    ),
    markSessionCatalogChanged: vi.fn(),
    ...overrides.bridge,
  } as unknown as AcpSessionBridge;
  return {
    workspaceId,
    workspaceCwd,
    sessionRuntimeBaseDir: '',
    primary: overrides.primary ?? false,
    trusted: overrides.trusted ?? true,
    ...(overrides.provenance ? { provenance: overrides.provenance } : {}),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge,
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
    ...(overrides.generationGuard
      ? { generationGuard: overrides.generationGuard }
      : {}),
  };
}

describe('resolveInboxFastModelId', () => {
  const routes: InboxModelRoute[] = [
    makeRoute(
      'openai',
      'flash',
      'https://a.example.com/v1/chat/completions',
      'qwen-route:v1:flash-a',
    ),
    makeRoute(
      'openai',
      'flash',
      'https://b.example.com/v1/chat/completions',
      'qwen-route:v1:flash-b',
    ),
    makeRoute(
      'anthropic',
      'claude-haiku',
      'https://api.anthropic.com/v1/messages',
    ),
    makeRoute(
      'gemini',
      'gemini-flash',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash:generateContent',
    ),
    makeRoute(
      'anthropic',
      'local-claude',
      'http://127.0.0.1:4321/anthropic/v1/messages',
    ),
  ];

  it('resolves unanchored selectors via resolveDefaultInboxModelId', () => {
    expect(resolveInboxFastModelId(routes, 'anthropic:claude-haiku')).toBe(
      'claude-haiku(anthropic)',
    );
    expect(resolveInboxFastModelId(routes, 'openai:flash')).toBeUndefined();
  });

  it('disambiguates duplicate routes using anchored baseUrl suffix', () => {
    expect(
      resolveInboxFastModelId(routes, 'openai:flash\0https://b.example.com/v1'),
    ).toBe('qwen-route:v1:flash-b');
    expect(
      resolveInboxFastModelId(
        routes,
        'anthropic:claude-haiku\0https://api.anthropic.com',
      ),
    ).toBe('claude-haiku(anthropic)');
    expect(
      resolveInboxFastModelId(
        routes,
        'gemini:gemini-flash\0https://generativelanguage.googleapis.com',
      ),
    ).toBe('gemini-flash(gemini)');
    expect(
      resolveInboxFastModelId(
        routes,
        'anthropic:local-claude\0http://127.0.0.1:4321/anthropic',
      ),
    ).toBe('local-claude(anthropic)');
  });

  it('never redirects a deleted anchored endpoint to another provider', () => {
    expect(
      resolveInboxFastModelId(
        routes,
        'openai:flash\0https://deleted.example.com/v1',
      ),
    ).toBeUndefined();
    expect(
      resolveInboxFastModelId(
        routes,
        'anthropic:claude-haiku\0https://evil.example.com/v1',
      ),
    ).toBeUndefined();
  });

  it('fails closed on malformed, empty, remote-http, or credential-bearing anchors', () => {
    for (const value of [
      'openai:flash\0',
      '\0https://a.example.com/v1',
      'openai:flash\0http://a.example.com/v1',
      'openai:flash\0https://user:pass@a.example.com/v1',
      'openai:flash\0https://a.example.com/v1?x=1',
      'openai:flash\0https://a.example.com/v1\0extra',
      'openai:flash\0not-a-url',
    ]) {
      expect(resolveInboxFastModelId(routes, value)).toBeUndefined();
    }
  });
});

describe('resolveInboxAuditFilePath', () => {
  it('derives deterministic per-(workspace, port) audit ledger path', () => {
    const primary = makeRuntime({ workspaceCwd: '/repo/main', primary: true });
    const p1 = resolveInboxAuditFilePath({ primary }, 4170, '/tmp/runtime');
    const p2 = resolveInboxAuditFilePath({ primary }, 4170, '/tmp/runtime');
    const p3 = resolveInboxAuditFilePath({ primary }, 4171, '/tmp/runtime');
    expect(p1).toBe(p2);
    expect(p1).not.toBe(p3);
    expect(p1).toMatch(
      /^\/tmp\/runtime\/serve\/inbox\/[a-f0-9]{64}\.audit\.json$/,
    );
  });
});

describe('createInboxRuntimeInspector', () => {
  it('caches listWorkspaceSessions and collectActivePrWatches per workspace', async () => {
    const sessions = [
      makeSummary({ sessionId: 's1', displayName: 'One' }),
      makeSummary({ sessionId: 's2', displayName: 'Two' }),
    ];
    const runtime = makeRuntime({ sessions });
    const collectPrWatches = vi.fn(
      async () => new Map([['s2', new Set(['pr:1'])]]),
    );
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: (id) => (id === 'ws-a' ? runtime : undefined) },
      () => [],
      { collectPrWatches, readSidecarPrs: async () => undefined },
    );
    const signal = new AbortController().signal;
    const e1 = await inspect({ workspaceId: 'ws-a', sessionId: 's1', signal });
    const e2 = await inspect({ workspaceId: 'ws-a', sessionId: 's2', signal });

    expect(e1).toMatchObject({ state: 'idle', watching: false, title: 'One' });
    expect(e2).toMatchObject({ state: 'idle', watching: true, title: 'Two' });
    expect(runtime.bridge.listWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(collectPrWatches).toHaveBeenCalledTimes(1);
  });

  it('fails closed on untrusted, mismatched, unknown activeWorkState, or archived sessions', async () => {
    const untrusted = makeRuntime({ workspaceId: 'ws-u', trusted: false });
    const runtime = makeRuntime({
      workspaceId: 'ws-a',
      sessions: [
        makeSummary({ sessionId: 'archived', isArchived: true }),
        makeSummary({ sessionId: 'unknown', activeWorkState: 'unknown' }),
        makeSummary({
          sessionId: 'unsupported',
          activeWorkState: 'unsupported',
        }),
        makeSummary({ sessionId: 'wrong-cwd', workspaceCwd: '/ws/other' }),
      ],
    });
    const inspect = createInboxRuntimeInspector(
      {
        getByWorkspaceId: (id) =>
          id === 'ws-u' ? untrusted : id === 'ws-a' ? runtime : undefined,
      },
      () => [],
      {
        collectPrWatches: async () => new Map(),
        readSidecarPrs: async () => undefined,
      },
    );
    const signal = new AbortController().signal;
    for (const [workspaceId, sessionId] of [
      ['ws-u', 'sess-1'],
      ['ws-missing', 'sess-1'],
      ['ws-a', 'archived'],
      ['ws-a', 'unknown'],
      ['ws-a', 'unsupported'],
      ['ws-a', 'wrong-cwd'],
    ] as const) {
      expect(await inspect({ workspaceId, sessionId, signal })).toBeUndefined();
    }
  });

  it('derives PR evidence signals, roles, worktreeRemoved object, and merges sidecar updates', async () => {
    const urls = {
      merged: 'https://github.com/org/repo/pull/10',
      conflict: 'https://github.com/org/repo/pull/11',
      ci: 'https://github.com/org/repo/pull/12',
      ready: 'https://github.com/org/repo/pull/13',
      verify: 'https://github.com/org/repo/pull/14',
    };
    const events: InboxEvent[] = Object.entries(urls).map(([k, url], i) => ({
      id: computePrEventId('ws-a', 's1', url),
      version: `v-${k}-${i}`,
      kind: k === 'merged' ? 'pr_merged_cleanup' : 'pr_attention',
      workspaceId: 'ws-a',
      sessionId: 's1',
      summary: k,
      occurredAt: i + 1,
    }));
    const livePrs: SessionPrInfo[] = [
      { number: 10, url: urls.merged, state: 'open', source: 'create' },
      {
        number: 11,
        url: urls.conflict,
        state: 'open',
        source: 'worktree',
        activity: {
          observedAt: '2026-12-17T00:00:00Z',
          mergeable: 'conflicting',
        },
      },
      {
        number: 12,
        url: urls.ci,
        state: 'open',
        activity: {
          observedAt: '2026-12-17T00:00:00Z',
          checks: 'failing',
          failingChecks: Array.from({ length: 12 }, (_, idx) => `chk-${idx}`),
        },
      },
      {
        number: 13,
        url: urls.ready,
        state: 'open',
        activity: {
          observedAt: '2026-12-17T00:00:00Z',
          commentsObservedAt: '2026-12-17T00:01:00Z',
          checks: 'passing',
          mergeStateStatus: 'clean',
        },
      },
      {
        number: 14,
        url: urls.verify,
        state: 'open',
        role: 'verify',
        activity: {
          observedAt: '2026-12-17T00:00:00Z',
          reviewDecision: 'changes_requested',
        },
      },
    ];
    const sidecarPrs: SessionPrInfo[] = [
      { number: 10, url: urls.merged, state: 'merged', source: 'create' },
    ];
    const runtime = makeRuntime({
      sessions: [
        makeSummary({
          sessionId: 's1',
          worktree: {
            slug: 'wt-1',
            path: '/wt/1',
            branch: 'feat/x',
            worktreeRemoved: { archiveKey: 'arc-1' },
          },
          prs: livePrs,
        }),
      ],
    });
    const observedNumbers: number[] = [];
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: () => runtime },
      () => events,
      {
        collectPrWatches: async () => undefined,
        readSidecarPrs: async () => sidecarPrs,
        onPrEvidence: (ev) => {
          if (ev.number !== undefined) observedNumbers.push(ev.number);
        },
      },
    );

    const evidence = await inspect({
      workspaceId: 'ws-a',
      sessionId: 's1',
      signal: new AbortController().signal,
    });

    expect(evidence).toMatchObject({
      workspaceId: 'ws-a',
      sessionId: 's1',
      state: 'idle',
      hasWorktree: true,
      worktreeRemoved: true,
    });
    expect(evidence?.watching).toBeUndefined();
    expect(observedNumbers).toEqual([10, 11, 12, 13, 14]);
    expect(evidence?.prs).toEqual([
      expect.objectContaining({
        eventId: events[0]!.id,
        version: events[0]!.version,
        number: 10,
        role: 'create',
        signal: 'merged',
        status: 'clear',
      }),
      expect.objectContaining({
        eventId: events[1]!.id,
        version: events[1]!.version,
        number: 11,
        role: 'create',
        signal: 'conflict',
        status: 'human',
      }),
      expect.objectContaining({
        eventId: events[2]!.id,
        version: events[2]!.version,
        number: 12,
        role: 'other',
        signal: 'failingCi',
        status: 'human',
        failingChecks: Array.from({ length: 10 }, (_, idx) => `chk-${idx}`),
      }),
      expect.objectContaining({
        eventId: events[3]!.id,
        version: events[3]!.version,
        number: 13,
        role: 'other',
        signal: 'mergeReady',
        status: 'human',
      }),
      expect.objectContaining({
        eventId: events[4]!.id,
        version: events[4]!.version,
        number: 14,
        role: 'verify',
        signal: 'changesRequested',
        status: 'human',
      }),
    ]);
  });
});

describe('createInboxRuntimeExecutorDeps', () => {
  function makeExecutorRegistry(runtime: WorkspaceRuntime): WorkspaceRegistry {
    return {
      getByWorkspaceId: vi.fn((id: string) =>
        id === runtime.workspaceId ? runtime : undefined,
      ),
      resolveLiveSessionOwner: vi.fn(() => ({
        kind: 'found' as const,
        runtime,
      })),
      getManagedEntryByWorkspaceId: vi.fn(() => undefined),
    } as unknown as WorkspaceRegistry;
  }

  function makeArchiveCoordinator(): SessionArchiveCoordinator {
    return {
      runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<unknown>) =>
        fn(),
      ),
    } as unknown as SessionArchiveCoordinator;
  }

  it('enforces strict trusted workspace lookup, event version lock, idle check, and watch fail-closed', async () => {
    const runtime = makeRuntime({
      sessions: [
        makeSummary({ sessionId: 'idle-s', activeWorkState: 'idle' }),
        makeSummary({ sessionId: 'busy-s', hasActivePrompt: true }),
        makeSummary({ sessionId: 'unknown-s', activeWorkState: 'unknown' }),
        makeSummary({ sessionId: 'perm-s', isWaitingForPermission: true }),
      ],
    });
    const untrusted = makeRuntime({ workspaceId: 'ws-u', trusted: false });
    const registry = {
      ...makeExecutorRegistry(runtime),
      getByWorkspaceId: vi.fn((id: string) =>
        id === 'ws-a' ? runtime : id === 'ws-u' ? untrusted : undefined,
      ),
    } as unknown as WorkspaceRegistry;
    const collectPrWatches = vi
      .fn<() => Promise<Map<string, Set<string>> | undefined>>()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['idle-s', new Set(['pr:1'])]]))
      .mockResolvedValueOnce(undefined);

    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: registry,
      archiveCoordinator: makeArchiveCoordinator(),
      events: () => [
        {
          id: 'e1',
          version: 'v1',
          kind: 'pr_attention',
          summary: 'x',
          occurredAt: 1,
        },
      ],
      collectPrWatches,
    });

    expect(deps.getTrustedRuntime('ws-a')).toBe(runtime);
    expect(deps.getTrustedRuntime('ws-u')).toBeUndefined();
    expect(deps.getTrustedRuntime('missing')).toBeUndefined();
    expect(deps.isEventVersionCurrent('e1', 'v1')).toBe(true);
    expect(deps.isEventVersionCurrent('e1', 'v2')).toBe(false);
    expect(deps.isSessionIdle(runtime, 'idle-s')).toBe(true);
    expect(deps.isSessionIdle(runtime, 'busy-s')).toBe(false);
    expect(deps.isSessionIdle(runtime, 'unknown-s')).toBe(false);
    expect(deps.isSessionIdle(runtime, 'perm-s')).toBe(false);
    expect(deps.isSessionIdle(runtime, 'missing')).toBe(false);
    expect(await deps.hasActivePrWatch(runtime, 'idle-s')).toBe(false);
    expect(await deps.hasActivePrWatch(runtime, 'idle-s')).toBe(true);
    expect(await deps.hasActivePrWatch(runtime, 'idle-s')).toBeUndefined();
  });

  it('admits playbook prompt under shared archive lock with generation guard and live owner check', async () => {
    const guard = createWorkspaceGenerationGuard();
    const runtime = makeRuntime({
      generationGuard: guard,
      sessions: [makeSummary({ sessionId: 's1', activeWorkState: 'idle' })],
    });
    const registry = makeExecutorRegistry(runtime);
    const coordinator = makeArchiveCoordinator();
    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: registry,
      archiveCoordinator: coordinator,
      events: () => [],
    });

    const ok = await deps.dispatchPrompt(
      runtime,
      's1',
      'Canonical prompt text',
      'inbox:test-key-1',
    );
    expect(ok).toEqual({ ok: true });
    expect(coordinator.runSharedMany).toHaveBeenCalledWith(
      ['s1'],
      expect.any(Function),
    );
    expect(runtime.bridge.sendPrompt).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        sessionId: 's1',
        prompt: [{ type: 'text', text: 'Canonical prompt text' }],
      }),
      undefined,
      expect.objectContaining({
        submittedPrompt: 'Canonical prompt text',
        userPrompt: true,
      }),
    );

    // Closed generation fails closed without calling sendPrompt again.
    guard.close();
    const closed = await deps.dispatchPrompt(
      runtime,
      's1',
      'Canonical prompt text',
      'inbox:test-key-2',
    );
    expect(closed.ok).toBe(false);
    expect(runtime.bridge.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('rejects dispatchPrompt for internal/standalone runtimes and non-live sessions', async () => {
    const internal = makeRuntime({ provenance: 'live-conversation' });
    const registry = makeExecutorRegistry(internal);
    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: registry,
      archiveCoordinator: makeArchiveCoordinator(),
      events: () => [],
    });
    expect(
      await deps.dispatchPrompt(internal, 's1', 'prompt', 'inbox:k1'),
    ).toEqual({
      ok: false,
      reason: 'This action is not supported in a standalone session',
    });

    const normal = makeRuntime();
    const missingRegistry = {
      ...makeExecutorRegistry(normal),
      resolveLiveSessionOwner: vi.fn(() => ({ kind: 'not_found' as const })),
    } as unknown as WorkspaceRegistry;
    const deps2 = createInboxRuntimeExecutorDeps({
      workspaceRegistry: missingRegistry,
      archiveCoordinator: makeArchiveCoordinator(),
      events: () => [],
    });
    expect(
      await deps2.dispatchPrompt(normal, 's1', 'prompt', 'inbox:k2'),
    ).toEqual({
      ok: false,
      reason: 'Session is not currently live',
    });
  });

  it('fails closed in archiveSession and unarchiveSession when runtime generation is closed', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const runtime = makeRuntime({ generationGuard: guard });
    const registry = makeExecutorRegistry(runtime);
    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: registry,
      archiveCoordinator: makeArchiveCoordinator(),
      events: () => [],
    });

    const arc = await deps.archiveSession(runtime, 's1');
    expect(arc.ok).toBe(false);
    const unarc = await deps.unarchiveSession(runtime, 's1');
    expect(unarc.ok).toBe(false);
  });
});
