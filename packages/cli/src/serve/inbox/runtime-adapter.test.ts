/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { describe, expect, it, vi } from 'vitest';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { InboxModelRoute } from './conversation-model.js';
import type { InboxEvent } from './events.js';
import { gh, mkRt, mkSum, sig } from './inbox-fixtures.test-helper.js';
import {
  computePrEventId,
  createInboxRuntimeExecutorDeps,
  createInboxRuntimeInspector,
  resolveInboxAuditFilePath,
  resolveInboxFastModelId,
} from './runtime-adapter.js';

const mkRoute = (
  protocol: InboxModelRoute['protocol'],
  model: string,
  endpoint: string,
  id = `${model}(${protocol})`,
): InboxModelRoute => ({
  id,
  label: model,
  model,
  protocol,
  endpoint,
  apiKey: 's',
});

describe('resolveInboxFastModelId', () => {
  const gUrl =
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash:generateContent';
  const routes: InboxModelRoute[] = [
    mkRoute(
      'openai',
      'flash',
      'https://a.example.com/v1/chat/completions',
      'qwen-route:v1:flash-a',
    ),
    mkRoute(
      'openai',
      'flash',
      'https://b.example.com/v1/chat/completions',
      'qwen-route:v1:flash-b',
    ),
    mkRoute(
      'anthropic',
      'claude-haiku',
      'https://api.anthropic.com/v1/messages',
    ),
    mkRoute('gemini', 'gemini-flash', gUrl),
    mkRoute(
      'anthropic',
      'local-claude',
      'http://127.0.0.1:4321/anthropic/v1/messages',
    ),
  ];

  it.each<[string, string | undefined]>([
    ['anthropic:claude-haiku', 'claude-haiku(anthropic)'],
    ['openai:flash', undefined],
    ['openai:flash\0https://b.example.com/v1', 'qwen-route:v1:flash-b'],
    [
      'anthropic:claude-haiku\0https://api.anthropic.com',
      'claude-haiku(anthropic)',
    ],
    [
      'gemini:gemini-flash\0https://generativelanguage.googleapis.com',
      'gemini-flash(gemini)',
    ],
    [
      'anthropic:local-claude\0http://127.0.0.1:4321/anthropic',
      'local-claude(anthropic)',
    ],
    ['openai:flash\0https://deleted.example.com/v1', undefined],
    ['anthropic:claude-haiku\0https://evil.example.com/v1', undefined],
    ['openai:flash\0', undefined],
    ['\0https://a.example.com/v1', undefined],
    ['openai:flash\0http://a.example.com/v1', undefined],
    ['openai:flash\0https://user:pass@a.example.com/v1', undefined],
    ['openai:flash\0https://a.example.com/v1?x=1', undefined],
    ['openai:flash\0https://a.example.com/v1\0extra', undefined],
    ['openai:flash\0not-a-url', undefined],
  ])('resolves %j -> %j', (sel, expected) => {
    expect(resolveInboxFastModelId(routes, sel)).toBe(expected);
  });
});

describe('resolveInboxAuditFilePath', () => {
  it('derives deterministic per-(workspace, port) audit ledger path', () => {
    const primary = mkRt({ workspaceCwd: '/repo/main', primary: true });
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
    const rt = mkRt({
      sessions: [
        mkSum({ sessionId: 's1', displayName: 'One' }),
        mkSum({ sessionId: 's2', displayName: 'Two' }),
      ],
    });
    const collectPrWatches = vi.fn(
      async () => new Map([['s2', new Set(['pr:1'])]]),
    );
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: (id) => (id === 'ws-a' ? rt : undefined) },
      () => [],
      { collectPrWatches, readSidecarPrs: async () => undefined },
    );
    const s = sig();
    expect(
      await inspect({ workspaceId: 'ws-a', sessionId: 's1', signal: s }),
    ).toMatchObject({
      state: 'idle',
      watching: false,
      title: 'One',
    });
    expect(
      await inspect({ workspaceId: 'ws-a', sessionId: 's2', signal: s }),
    ).toMatchObject({
      state: 'idle',
      watching: true,
      title: 'Two',
    });
    expect(rt.bridge.listWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(collectPrWatches).toHaveBeenCalledTimes(1);
  });

  it('fails closed on untrusted, mismatched, unknown activeWorkState, or archived sessions', async () => {
    const untrusted = mkRt({ workspaceId: 'ws-u', trusted: false });
    const rt = mkRt({
      workspaceId: 'ws-a',
      sessions: [
        mkSum({ sessionId: 'archived', isArchived: true }),
        mkSum({ sessionId: 'unknown', activeWorkState: 'unknown' }),
        mkSum({ sessionId: 'unsupported', activeWorkState: 'unsupported' }),
        mkSum({ sessionId: 'wrong-cwd', workspaceCwd: '/ws/other' }),
      ],
    });
    const map = new Map([
      ['ws-u', untrusted],
      ['ws-a', rt],
    ]);
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: (id) => map.get(id) },
      () => [],
      {
        collectPrWatches: async () => new Map(),
        readSidecarPrs: async () => undefined,
      },
    );
    const s = sig();
    for (const [workspaceId, sessionId] of [
      ['ws-u', 'sess-1'],
      ['ws-missing', 'sess-1'],
      ['ws-a', 'archived'],
      ['ws-a', 'unknown'],
      ['ws-a', 'unsupported'],
      ['ws-a', 'wrong-cwd'],
    ] as const) {
      expect(
        await inspect({ workspaceId, sessionId, signal: s }),
      ).toBeUndefined();
    }
  });

  it('derives PR evidence signals, roles, worktreeRemoved object, and merges sidecar updates', async () => {
    const keys = ['merged', 'conflict', 'ci', 'ready', 'verify'] as const;
    const events: InboxEvent[] = keys.map((k, i) => ({
      id: computePrEventId('ws-a', 's1', gh(10 + i)),
      version: `v-${k}-${i}`,
      kind: k === 'merged' ? 'pr_merged_cleanup' : 'pr_attention',
      workspaceId: 'ws-a',
      sessionId: 's1',
      summary: k,
      occurredAt: i + 1,
    }));
    const obs = '2026-12-17T00:00:00Z';
    const chks = (n: number) => Array.from({ length: n }, (_, i) => `chk-${i}`);
    const pr = (n: number, x: Partial<SessionPrInfo> = {}): SessionPrInfo => ({
      number: n,
      url: gh(n),
      state: 'open',
      ...x,
    });
    const livePrs: SessionPrInfo[] = [
      pr(10, { source: 'create' }),
      pr(11, {
        source: 'worktree',
        activity: { observedAt: obs, mergeable: 'conflicting' },
      }),
      pr(12, {
        activity: {
          observedAt: obs,
          checks: 'failing',
          failingChecks: chks(12),
        },
      }),
      pr(13, {
        activity: {
          observedAt: obs,
          commentsObservedAt: '2026-12-17T00:01:00Z',
          checks: 'passing',
          mergeStateStatus: 'clean',
        },
      }),
      pr(14, {
        role: 'verify',
        activity: { observedAt: obs, reviewDecision: 'changes_requested' },
      }),
    ];
    const wt = {
      slug: 'wt-1',
      path: '/wt/1',
      branch: 'feat/x',
      worktreeRemoved: { archiveKey: 'arc-1' },
    };
    const rt = mkRt({
      sessions: [mkSum({ sessionId: 's1', worktree: wt, prs: livePrs })],
    });
    const seen: number[] = [];
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: () => rt },
      () => events,
      {
        collectPrWatches: async () => undefined,
        readSidecarPrs: async () => [
          pr(10, { state: 'merged', source: 'create' }),
        ],
        onPrEvidence: (e) => {
          if (e.number !== undefined) seen.push(e.number);
        },
      },
    );

    const ev = await inspect({
      workspaceId: 'ws-a',
      sessionId: 's1',
      signal: sig(),
    });
    expect(ev).toMatchObject({
      workspaceId: 'ws-a',
      sessionId: 's1',
      state: 'idle',
      hasWorktree: true,
      worktreeRemoved: true,
    });
    expect(ev?.watching).toBeUndefined();
    expect(seen).toEqual([10, 11, 12, 13, 14]);
    const exp = (
      i: number,
      role: string,
      signal: string,
      status: string,
      x?: Record<string, unknown>,
    ) =>
      expect.objectContaining({
        eventId: events[i]!.id,
        version: events[i]!.version,
        number: 10 + i,
        role,
        signal,
        status,
        ...x,
      });
    expect(ev?.prs).toEqual([
      exp(0, 'create', 'merged', 'clear'),
      exp(1, 'create', 'conflict', 'human'),
      exp(2, 'other', 'failingCi', 'human', { failingChecks: chks(10) }),
      exp(3, 'other', 'mergeReady', 'human'),
      exp(4, 'verify', 'changesRequested', 'human'),
    ]);
  });
});

describe('createInboxRuntimeExecutorDeps', () => {
  const mkReg = (rt: WorkspaceRuntime) =>
    ({
      getByWorkspaceId: vi.fn((id: string) =>
        id === rt.workspaceId ? rt : undefined,
      ),
      resolveLiveSessionOwner: vi.fn(() => ({
        kind: 'found' as const,
        runtime: rt,
      })),
      getManagedEntryByWorkspaceId: vi.fn(() => undefined),
    }) as unknown as WorkspaceRegistry;

  const mkCoord = () =>
    ({
      runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<unknown>) =>
        fn(),
      ),
    }) as unknown as SessionArchiveCoordinator;

  it('enforces strict trusted workspace lookup, event version lock, idle check, and watch fail-closed', async () => {
    const rt = mkRt({
      sessions: [
        mkSum({ sessionId: 'idle-s', activeWorkState: 'idle' }),
        mkSum({ sessionId: 'busy-s', hasActivePrompt: true }),
        mkSum({ sessionId: 'unknown-s', activeWorkState: 'unknown' }),
        mkSum({ sessionId: 'perm-s', isWaitingForPermission: true }),
      ],
    });
    const untrusted = mkRt({ workspaceId: 'ws-u', trusted: false });
    const map = new Map([
      ['ws-a', rt],
      ['ws-u', untrusted],
    ]);
    const reg = {
      ...mkReg(rt),
      getByWorkspaceId: vi.fn((id: string) => map.get(id)),
    } as unknown as WorkspaceRegistry;
    const collectPrWatches = vi
      .fn<() => Promise<Map<string, Set<string>> | undefined>>()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['idle-s', new Set(['pr:1'])]]))
      .mockResolvedValueOnce(undefined);

    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: reg,
      archiveCoordinator: mkCoord(),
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

    expect([
      deps.getTrustedRuntime('ws-a'),
      deps.getTrustedRuntime('ws-u'),
      deps.getTrustedRuntime('missing'),
    ]).toEqual([rt, undefined, undefined]);
    expect([
      deps.isEventVersionCurrent('e1', 'v1'),
      deps.isEventVersionCurrent('e1', 'v2'),
    ]).toEqual([true, false]);
    expect(deps.isSessionIdle(rt, 'idle-s')).toBe(true);
    for (const sid of ['busy-s', 'unknown-s', 'perm-s', 'missing']) {
      expect(deps.isSessionIdle(rt, sid)).toBe(false);
    }
    expect(await deps.hasActivePrWatch(rt, 'idle-s')).toBe(false);
    expect(await deps.hasActivePrWatch(rt, 'idle-s')).toBe(true);
    expect(await deps.hasActivePrWatch(rt, 'idle-s')).toBeUndefined();
  });

  it('admits playbook prompt under shared archive lock with generation guard and live owner check', async () => {
    const guard = createWorkspaceGenerationGuard();
    const rt = mkRt({
      generationGuard: guard,
      sessions: [mkSum({ sessionId: 's1' })],
    });
    const coord = mkCoord();
    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: mkReg(rt),
      archiveCoordinator: coord,
      events: () => [],
    });

    const p = 'Canonical prompt text';
    expect(await deps.dispatchPrompt(rt, 's1', p, 'inbox:test-key-1')).toEqual({
      ok: true,
    });
    expect(coord.runSharedMany).toHaveBeenCalledWith(
      ['s1'],
      expect.any(Function),
    );
    expect(rt.bridge.sendPrompt).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        sessionId: 's1',
        prompt: [{ type: 'text', text: p }],
      }),
      undefined,
      expect.objectContaining({ submittedPrompt: p, userPrompt: true }),
    );

    guard.close();
    expect(
      (await deps.dispatchPrompt(rt, 's1', p, 'inbox:test-key-2')).ok,
    ).toBe(false);
    expect(rt.bridge.sendPrompt).toHaveBeenCalledTimes(1);
    expect((await deps.archiveSession(rt, 's1')).ok).toBe(false);
    expect((await deps.unarchiveSession(rt, 's1')).ok).toBe(false);
  });

  it('rejects dispatchPrompt for internal/standalone runtimes and non-live sessions', async () => {
    const internal = mkRt({ provenance: 'live-conversation' });
    const d1 = createInboxRuntimeExecutorDeps({
      workspaceRegistry: mkReg(internal),
      archiveCoordinator: mkCoord(),
      events: () => [],
    });
    expect(
      await d1.dispatchPrompt(internal, 's1', 'prompt', 'inbox:k1'),
    ).toEqual({
      ok: false,
      reason: 'This action is not supported in a standalone session',
    });

    const normal = mkRt();
    const reg2 = {
      ...mkReg(normal),
      resolveLiveSessionOwner: vi.fn(() => ({ kind: 'not_found' as const })),
    } as unknown as WorkspaceRegistry;
    const d2 = createInboxRuntimeExecutorDeps({
      workspaceRegistry: reg2,
      archiveCoordinator: mkCoord(),
      events: () => [],
    });
    expect(await d2.dispatchPrompt(normal, 's1', 'prompt', 'inbox:k2')).toEqual(
      {
        ok: false,
        reason: 'Session is not currently live',
      },
    );
  });
});
