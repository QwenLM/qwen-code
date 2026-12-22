/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  type SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  getCronFilePath,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionWriterLostError,
  type SessionWriterLease,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { describe, expect, it, vi } from 'vitest';
import { PrRepairModelRouter } from '../server/pr-repair-model-router.js';
import { DEFAULT_AUTOFIX_PR_REPAIR_CONFIG } from '../server/pr-watch-config.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import type { InboxModelRoute } from './conversation-model.js';
import type { InboxEvent } from './events.js';
import * as fx from './inbox-fixtures.test-helper.js';
import * as ra from './runtime-adapter.js';
const { gh, mkColdChats, mkRt, mkSum, sig } = fx;
const { computePrEventId, createInboxRuntimeExecutorDeps } = ra;
const { createInboxRuntimeInspector, resolveInboxAuditFilePath } = ra;
const { resolveInboxFastModelId } = ra;
const uid = (d: string) =>
  `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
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
  registryRouteKey: `${protocol}/${model}`,
  endpoint,
  apiKey: 's',
});

describe('resolveInboxFastModelId', () => {
  const [A, B, C, G, L] = [
    'https://a.example.com/v1',
    'https://b.example.com/v1',
    'https://api.anthropic.com',
    'https://generativelanguage.googleapis.com',
    'http://127.0.0.1:4321/anthropic',
  ];
  const routes: InboxModelRoute[] = [
    mkRoute(
      'openai',
      'flash',
      `${A}/chat/completions`,
      'qwen-route:v1:flash-a',
    ),
    mkRoute(
      'openai',
      'flash',
      `${B}/chat/completions`,
      'qwen-route:v1:flash-b',
    ),
    mkRoute('anthropic', 'claude-haiku', `${C}/v1/messages`),
    mkRoute(
      'gemini',
      'gemini-flash',
      `${G}/v1beta/models/gemini-flash:generateContent`,
    ),
    mkRoute('anthropic', 'local-claude', `${L}/v1/messages`),
  ];

  it('resolves anchored, protocol-qualified, and malformed fastModel selectors', () => {
    const hits: Array<[string, string]> = [
      ['anthropic:claude-haiku', 'claude-haiku(anthropic)'],
      [`openai:flash\0${B}`, 'qwen-route:v1:flash-b'],
      [`anthropic:claude-haiku\0${C}`, 'claude-haiku(anthropic)'],
      [`gemini:gemini-flash\0${G}`, 'gemini-flash(gemini)'],
      [`anthropic:local-claude\0${L}`, 'local-claude(anthropic)'],
    ];
    for (const [s, e] of hits) eq(resolveInboxFastModelId(routes, s), e);
    const bads = [
      'openai:flash',
      'openai:flash\0https://deleted.example.com/v1',
      'anthropic:claude-haiku\0https://evil.example.com/v1',
      'openai:flash\0',
      `\0${A}`,
      'openai:flash\0http://a.example.com/v1',
      'openai:flash\0https://user:pass@a.example.com/v1',
      `openai:flash\0${A}?x=1`,
      `openai:flash\0${A}\0extra`,
      'openai:flash\0not-a-url',
    ];
    eq(
      bads.map((s) => resolveInboxFastModelId(routes, s)),
      bads.map(() => undefined),
    );
  });
});

describe('resolveInboxAuditFilePath', () => {
  it('derives deterministic per-(workspace, port) audit ledger path', () => {
    const primary = mkRt({ workspaceCwd: '/repo/main', primary: true });
    const [p1, p2, p3] = [4170, 4170, 4171].map((port) =>
      resolveInboxAuditFilePath({ primary }, port, '/tmp/runtime'),
    );
    eq([p1 === p2, p1 !== p3], [true, true]);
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
    const w = vi.fn(async () => new Map([['s2', new Set(['pr:1'])]]));
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: (id) => (id === 'ws-a' ? rt : undefined) },
      () => [],
      { collectPrWatches: w, readSidecarPrs: async () => undefined },
    );
    const run = (s: string) =>
      inspect({ workspaceId: 'ws-a', sessionId: s, signal: sig() });
    expect(await run('s1')).toMatchObject({
      state: 'idle',
      watching: false,
      title: 'One',
    });
    expect(await run('s2')).toMatchObject({
      state: 'idle',
      watching: true,
      title: 'Two',
    });
    const listCalls = (
      rt.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
    ).mock.calls.length;
    eq([listCalls, w.mock.calls.length], [1, 1]);
  });

  it('fails closed on untrusted, mismatched, unknown activeWorkState, or archived sessions', async () => {
    const s = (sessionId: string, x?: Parameters<typeof mkSum>[0]) =>
      mkSum({ sessionId, ...x });
    const map = new Map([
      ['ws-u', mkRt({ workspaceId: 'ws-u', trusted: false })],
      [
        'ws-a',
        mkRt({
          workspaceId: 'ws-a',
          sessions: [
            s('archived', { isArchived: true }),
            s('unknown', { activeWorkState: 'unknown' }),
            s('unsupported', { activeWorkState: 'unsupported' }),
            s('wrong-cwd', { workspaceCwd: '/ws/other' }),
          ],
        }),
      ],
    ]);
    const inspect = createInboxRuntimeInspector(
      { getByWorkspaceId: (id) => map.get(id) },
      () => [],
      {
        collectPrWatches: async () => new Map(),
        readSidecarPrs: async () => undefined,
      },
    );
    const cases: Array<[string, string]> = [
      ['ws-u', 'sess-1'],
      ['ws-missing', 'sess-1'],
      ['ws-a', 'archived'],
      ['ws-a', 'unknown'],
      ['ws-a', 'unsupported'],
      ['ws-a', 'wrong-cwd'],
    ];
    for (const [workspaceId, sessionId] of cases)
      eq(await inspect({ workspaceId, sessionId, signal: sig() }), undefined);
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
    const act = (x: Record<string, unknown>) => ({
      activity: { observedAt: obs, ...x },
    });
    const cleanAct = {
      commentsObservedAt: '2026-12-17T00:01:00Z',
      checks: 'passing',
      mergeStateStatus: 'clean',
    };
    const livePrs = [
      pr(10, { source: 'create' }),
      pr(11, { source: 'worktree', ...act({ mergeable: 'conflicting' }) }),
      pr(12, act({ checks: 'failing', failingChecks: chks(12) })),
      pr(13, act(cleanAct)),
      pr(14, {
        role: 'verify',
        ...act({ reviewDecision: 'changes_requested' }),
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
    expect([ev?.watching, seen]).toEqual([undefined, [10, 11, 12, 13, 14]]);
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

  it('inspects cold active disk sessions with worktree/title/hasOpenPr/per-PR watch while rejecting symlinks and corrupt worktree fail-closed', async () => {
    const f = await mkColdChats('inbox-cold-');
    try {
      const [idOk, idBad, idSym, idAbs] = ['1', '2', '3', '4'].map(uid);
      const wj = (n: string, v: unknown) => f.write(n, JSON.stringify(v));
      await f.writeRec(idOk);
      await f.writeRec(idBad);
      await f.write(`${idBad}.worktree.json`, '{broken');
      await f.write(`${idBad}.pr.json`, '{broken');
      const ts = '2026-12-17T00:00:00Z';
      const prRec = (number: number, state: string, activity?: unknown) => ({
        number,
        url: gh(number),
        state,
        source: 'create',
        createdAt: ts,
        ...(activity ? { activity } : {}),
      });
      await wj(`${idOk}.title.json`, {
        version: 1,
        displayName: 'Cold Title',
        source: 'manual',
        updatedAt: ts,
      });
      const openAct = { observedAt: ts, checks: 'failing' };
      await wj(`${idOk}.pr.json`, {
        prs: [prRec(10, 'open', openAct), prRec(11, 'merged')],
      });
      await f.linkRec(idSym);
      const evs = [10, 11].map((n) => ({
        id: computePrEventId('ws-a', idOk, gh(n)),
        version: 'v1',
        kind: n === 10 ? 'pr_attention' : 'pr_merged_cleanup',
        workspaceId: 'ws-a',
        sessionId: idOk,
        summary: `#${n}`,
        occurredAt: n,
      }));
      const watches = new Map([[idOk, new Set(['github.com/org/repo#10'])]]);
      const inspect = createInboxRuntimeInspector(
        { getByWorkspaceId: () => f.rt },
        () => evs,
        { collectPrWatches: async () => watches },
      );
      const go = (sid: string) =>
        inspect({ workspaceId: 'ws-a', sessionId: sid, signal: sig() });
      const ok = await go(idOk);
      expect(ok).toMatchObject({
        state: 'idle',
        hasWorktree: false,
        hasOpenPr: true,
        watching: true,
        title: 'Cold Title',
      });
      const prs = ok?.prs?.map((p) => [p.number, p.watching]);
      eq(
        [prs, await go(idSym), await go(idAbs)],
        [
          [
            [10, true],
            [11, false],
          ],
          undefined,
          undefined,
        ],
      );
      expect(await go(idBad)).toMatchObject({
        hasWorktree: true,
        worktreeRemoved: false,
        hasOpenPr: true,
      });
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });
});

describe('createInboxRuntimeExecutorDeps', () => {
  const mkReg = (rt: WorkspaceRuntime, extra: Record<string, unknown> = {}) =>
    ({
      getByWorkspaceId: vi.fn((id: string) =>
        id === rt.workspaceId ? rt : undefined,
      ),
      resolveLiveSessionOwner: vi.fn(() => ({
        kind: 'found' as const,
        runtime: rt,
      })),
      getManagedEntryByWorkspaceId: vi.fn(() => undefined),
      ...extra,
    }) as unknown as WorkspaceRegistry;
  const mkCoord = () =>
    ({
      runSharedMany: vi.fn(async (_i: string[], fn: () => Promise<unknown>) =>
        fn(),
      ),
    }) as unknown as SessionArchiveCoordinator;
  const mkD = (
    rt: WorkspaceRuntime,
    o: Partial<Parameters<typeof createInboxRuntimeExecutorDeps>[0]> = {},
  ) =>
    createInboxRuntimeExecutorDeps({
      workspaceRegistry: mkReg(rt),
      archiveCoordinator: mkCoord(),
      events: () => [],
      ...o,
    });

  it('enforces strict trusted workspace lookup, event version lock, idle check, and watch fail-closed', async () => {
    const rt = mkRt({
      sessions: [
        mkSum({ sessionId: 'idle-s', activeWorkState: 'idle' }),
        mkSum({ sessionId: 'busy-s', hasActivePrompt: true }),
        mkSum({ sessionId: 'unknown-s', activeWorkState: 'unknown' }),
        mkSum({ sessionId: 'perm-s', isWaitingForPermission: true }),
      ],
    });
    const map = new Map([
      ['ws-a', rt],
      ['ws-u', mkRt({ workspaceId: 'ws-u', trusted: false })],
    ]);
    const reg = mkReg(rt, {
      getByWorkspaceId: vi.fn((id: string) => map.get(id)),
    });
    const collectPrWatches = vi
      .fn<() => Promise<Map<string, Set<string>> | undefined>>()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['idle-s', new Set(['pr:1'])]]))
      .mockResolvedValueOnce(undefined);
    const e1 = {
      id: 'e1',
      version: 'v1',
      kind: 'pr_attention',
      summary: 'x',
      occurredAt: 1,
    };
    const deps = mkD(rt, {
      workspaceRegistry: reg,
      events: () => [e1],
      collectPrWatches,
    });
    const sids = ['idle-s', 'busy-s', 'unknown-s', 'perm-s', 'missing'];
    const idleRes = await Promise.all(
      sids.map((s) => deps.isSessionIdle(rt, s)),
    );
    const w10 = new Map([['idle-s', new Set(['github.com/org/repo#10'])]]);
    const scoped = mkD(rt, { collectPrWatches: async () => w10 });
    const hw = (d: typeof deps, k?: string) =>
      d.hasActivePrWatch(rt, 'idle-s', k);
    eq(
      ['ws-a', 'ws-u', 'missing'].map((id) => deps.getTrustedRuntime(id)),
      [rt, undefined, undefined],
    );
    eq(
      ['v1', 'v2'].map((v) => deps.isEventVersionCurrent('e1', v)),
      [true, false],
    );
    eq(idleRes, [true, false, false, false, false]);
    eq(
      [await hw(deps), await hw(deps), await hw(deps)],
      [false, true, undefined],
    );
    eq(
      [
        await hw(scoped, 'github.com/org/repo#10'),
        await hw(scoped, 'github.com/org/repo#11'),
        await hw(scoped),
      ],
      [true, false, true],
    );
  });

  it('admits playbook prompt under shared archive lock with generation guard and live owner check', async () => {
    const guard = createWorkspaceGenerationGuard();
    const rt = mkRt({
      generationGuard: guard,
      sessions: [mkSum({ sessionId: 's1' })],
    });
    const coord = mkCoord();
    const deps = mkD(rt, { archiveCoordinator: coord });
    const p = 'Canonical prompt text';
    eq(await deps.dispatchPrompt(rt, 's1', p, 'inbox:test-key-1'), {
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
    const r = [
      (await deps.dispatchPrompt(rt, 's1', p, 'inbox:test-key-2')).ok,
      (await deps.archiveSession(rt, 's1')).ok,
      (await deps.unarchiveSession(rt, 's1')).ok,
    ];
    eq(r, [false, false, false]);
    expect(rt.bridge.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('keeps archive admission assertions valid after close moves the target offline', async () => {
    const rows: Array<ReturnType<typeof mkSum>> = [];
    const f = await mkColdChats('inbox-archive-', { sessions: rows });
    try {
      const sid = randomUUID();
      await f.write(
        `${sid}.jsonl`,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2024-01-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: f.ws,
          version: '1.0.0',
        })}\n`,
      );
      rows.push(mkSum({ sessionId: sid, workspaceCwd: f.ws }));
      let closed = false;
      (f.rt.bridge as unknown as Record<string, unknown>)['closeSession'] =
        vi.fn(async () => {
          closed = true;
          rows.length = 0;
        });
      const rt = f.rt;
      const registry = mkReg(rt, {
        resolveLiveSessionOwner: (id: string) =>
          id === sid && rows.length > 0
            ? { kind: 'found' as const, runtime: rt }
            : { kind: 'not_found' as const },
      });
      const deps = mkD(rt, {
        workspaceRegistry: registry,
        archiveCoordinator: new SessionArchiveCoordinator(),
      });
      const phases: string[] = [];
      const result = await deps.archiveSession(rt, sid, (phase) => {
        phases.push(phase);
        if (phase === 'before_close') {
          if (closed) throw new Error('target closed before admission');
        } else if (!closed) {
          throw new Error('expected target to be closed');
        }
      });
      eq(result, { ok: true });
      expect(phases[0]).toBe('before_close');
      expect(phases).toContain('verify_after_close');
      expect(phases.at(-1)).toBe('after_close');
      expect(existsSync(join(f.chatsDir, `${sid}.jsonl`))).toBe(false);
      expect(existsSync(join(f.chatsDir, 'archive', `${sid}.jsonl`))).toBe(
        true,
      );
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });

  it('keeps an applied archive result when follow-up maintenance fails', async () => {
    const rows: Array<ReturnType<typeof mkSum>> = [];
    const f = await mkColdChats('inbox-archive-maint-', { sessions: rows });
    try {
      const sid = randomUUID();
      await f.write(
        `${sid}.jsonl`,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2024-01-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: f.ws,
          version: '1.0.0',
        })}\n`,
      );
      rows.push(mkSum({ sessionId: sid, workspaceCwd: f.ws }));
      await runWithWorkspaceRuntimeStorage(f.rt, async () => {
        await updateCronTasks(f.ws, () => [
          {
            id: 'bound',
            cron: '0 9 * * *',
            prompt: 'p',
            recurring: true,
            createdAt: 1_700_000_000_000,
            lastFiredAt: null,
            sessionId: sid,
          },
        ]);
        const cronFile = getCronFilePath(f.ws);
        rmSync(cronFile);
        mkdirSync(cronFile);
      });
      (f.rt.bridge as unknown as Record<string, unknown>)['closeSession'] =
        vi.fn(async () => {
          rows.length = 0;
        });
      const rt = f.rt;
      const registry = mkReg(rt, {
        resolveLiveSessionOwner: (id: string) =>
          id === sid && rows.length > 0
            ? { kind: 'found' as const, runtime: rt }
            : { kind: 'not_found' as const },
      });
      const deps = mkD(rt, {
        workspaceRegistry: registry,
        archiveCoordinator: new SessionArchiveCoordinator(),
      });
      const result = await deps.archiveSession(rt, sid, () => {});
      expect(result).toMatchObject({
        ok: true,
        maintenanceError: expect.any(String),
      });
      expect(existsSync(join(f.chatsDir, `${sid}.jsonl`))).toBe(false);
      expect(existsSync(join(f.chatsDir, 'archive', `${sid}.jsonl`))).toBe(
        true,
      );
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });

  it('treats an applied archive as succeeded when lease release fails', async () => {
    const rows: Array<ReturnType<typeof mkSum>> = [];
    const f = await mkColdChats('inbox-archive-release-', { sessions: rows });
    try {
      const sid = randomUUID();
      await f.write(
        `${sid}.jsonl`,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2024-01-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: f.ws,
          version: '1.0.0',
        })}\n`,
      );
      rows.push(mkSum({ sessionId: sid, workspaceCwd: f.ws }));
      (f.rt.bridge as unknown as Record<string, unknown>)['closeSession'] =
        vi.fn(async () => {
          rows.length = 0;
        });
      const rt = f.rt;
      const registry = mkReg(rt, {
        resolveLiveSessionOwner: (id: string) =>
          id === sid && rows.length > 0
            ? { kind: 'found' as const, runtime: rt }
            : { kind: 'not_found' as const },
      });
      const deps = mkD(rt, {
        workspaceRegistry: registry,
        archiveCoordinator: new SessionArchiveCoordinator(),
      });
      const release = vi.fn(async () => {
        throw new SessionWriterLostError();
      });
      vi.spyOn(
        SessionService.prototype,
        'acquireSessionWriterLease',
      ).mockResolvedValue({
        assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
        assertCleanupOwned: vi.fn(),
        release,
      } as unknown as SessionWriterLease);
      const result = await deps.archiveSession(rt, sid, () => {});
      expect(result).toMatchObject({
        ok: true,
        maintenanceError: expect.stringMatching(/writer|lost/i),
      });
      expect(existsSync(join(f.chatsDir, `${sid}.jsonl`))).toBe(false);
      expect(existsSync(join(f.chatsDir, 'archive', `${sid}.jsonl`))).toBe(
        true,
      );
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });

  it('rejects dispatchPrompt for internal/standalone runtimes and non-live sessions, and restores cold active sessions', async () => {
    const internal = mkRt({ provenance: 'live-conversation' });
    eq(
      await mkD(internal).dispatchPrompt(internal, 's1', 'prompt', 'inbox:k1'),
      {
        ok: false,
        reason: 'This action is not supported in a standalone session',
      },
    );
    const normal = mkRt();
    const notFound = { kind: 'not_found' as const };
    const d2 = mkD(normal, {
      workspaceRegistry: mkReg(normal, {
        resolveLiveSessionOwner: vi.fn(() => notFound),
      }),
    });
    eq(await d2.dispatchPrompt(normal, 's1', 'prompt', 'inbox:k2'), {
      ok: false,
      reason: 'Session is not currently live',
    });
    const sessions: Array<ReturnType<typeof mkSum>> = [];
    let pending = false;
    let live = false;
    const coldRt = mkRt({
      sessions,
      bridge: { hasSessionOrPendingRegistration: vi.fn(() => pending) },
    });
    const restoreSession = vi.fn(async () => {
      live = true;
      sessions.push(mkSum({ sessionId: 'cold-s', activeWorkState: 'unknown' }));
    });
    const owner = vi.fn(() =>
      live ? { kind: 'found' as const, runtime: coldRt } : notFound,
    );
    const d3 = mkD(coldRt, {
      workspaceRegistry: mkReg(coldRt, { resolveLiveSessionOwner: owner }),
      isColdSessionActive: async (_r, sid) => sid === 'cold-s',
      restoreSession,
    });
    const dp = (sid: string, k: string) =>
      d3.dispatchPrompt(coldRt, sid, 'p', k);
    eq(await d3.isSessionIdle(coldRt, 'cold-s'), true);
    pending = true;
    eq(
      [
        await d3.isSessionIdle(coldRt, 'cold-s'),
        await dp('cold-s', 'inbox:k3'),
      ],
      [false, { ok: false, reason: 'Session is no longer idle' }],
    );
    pending = false;
    eq(
      [await dp('missing-s', 'inbox:k4'), await dp('cold-s', 'inbox:k5')],
      [{ ok: false, reason: 'Session not found' }, { ok: true }],
    );
    expect(restoreSession).toHaveBeenCalledWith(coldRt, 'cold-s');
  });

  it('uses production isActiveRegularDiskSession to accept regular active transcripts and reject symlink, empty, absent, or unsafe IDs', async () => {
    const f = await mkColdChats('inbox-exec-cold-');
    try {
      const [ok, sym, empty, abs] = ['a', 'b', 'c', 'd'].map(uid);
      await f.writeRec(ok);
      await f.linkRec(sym);
      await f.write(`${empty}.jsonl`, '');
      const trap = `{"sessionId":"escape","cwd":${JSON.stringify(f.ws)}}\n`;
      await f.write('../escape.jsonl', trap);
      const deps = mkD(f.rt);
      const ids = [ok, sym, empty, abs, '../escape'];
      const res = await Promise.all(
        ids.map((s) => deps.isSessionIdle(f.rt, s)),
      );
      eq(res, [true, false, false, false, false]);
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });

  it('switches session model transiently with persistDefault: false, supports cold-restore handoff, and applies configured repair pool', async () => {
    const setSessionModel = vi.fn(async () => ({}));
    const rt = mkRt({ sessions: [mkSum({ sessionId: 's1' })] });
    (
      rt.bridge as unknown as { setSessionModel: typeof setSessionModel }
    ).setSessionModel = setSessionModel;

    const deps = mkD(rt);
    // Unconfigured default repair pool is a pure no-op.
    eq(await deps.applyDefaultRepairModel!(rt, 's1'), { ok: true });
    expect(setSessionModel).not.toHaveBeenCalled();

    // Explicit model switch sets persistDefault: false under shared lock.
    eq(await deps.setSessionModel!(rt, 's1', 'deepseek-flash(ch-a)'), {
      ok: true,
    });
    expect(setSessionModel).toHaveBeenCalledWith(
      's1',
      {
        sessionId: 's1',
        modelId: 'deepseek-flash(ch-a)',
        _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false },
      },
      undefined,
    );

    // Cold session restored by setSessionModel hands off allowUnknownActiveWork to dispatchPrompt.
    const sessions: Array<ReturnType<typeof mkSum>> = [];
    const coldSetModel = vi.fn(async () => ({}));
    const coldRt = mkRt({ sessions });
    (
      coldRt.bridge as unknown as { setSessionModel: typeof coldSetModel }
    ).setSessionModel = coldSetModel;
    let live = false;
    const restoreSession = vi.fn(async () => {
      live = true;
      sessions.push(mkSum({ sessionId: 'cold-m', activeWorkState: 'unknown' }));
    });
    const coldDeps = mkD(coldRt, {
      workspaceRegistry: mkReg(coldRt, {
        resolveLiveSessionOwner: vi.fn(() =>
          live
            ? { kind: 'found' as const, runtime: coldRt }
            : { kind: 'not_found' as const },
        ),
      }),
      isColdSessionActive: async (_r, sid) => sid === 'cold-m',
      restoreSession,
    });
    eq(
      await coldDeps.setSessionModel!(coldRt, 'cold-m', 'deepseek-flash(ch-a)'),
      {
        ok: true,
      },
    );
    eq(
      await coldDeps.dispatchPrompt(coldRt, 'cold-m', 'fix CI', 'inbox:cold-m'),
      {
        ok: true,
      },
    );
    expect(restoreSession).toHaveBeenCalledTimes(1);
    expect(coldSetModel).toHaveBeenCalledTimes(1);
    expect(coldRt.bridge.sendPrompt).toHaveBeenCalledTimes(1);

    // Configured repairModelRouter fails over on 429 inside applyDefaultRepairModel.
    const poolSetModel = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('429'), { status: 429 }))
      .mockResolvedValueOnce({});
    const poolRt = mkRt({ sessions: [mkSum({ sessionId: 's2' })] });
    (
      poolRt.bridge as unknown as { setSessionModel: typeof poolSetModel }
    ).setSessionModel = poolSetModel;
    const router = new PrRepairModelRouter({
      ...DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
      modelServiceId: 'deepseek-flash(ch-a)',
      fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
    });
    const poolDeps = mkD(poolRt, { repairModelRouter: router });
    eq(await poolDeps.applyDefaultRepairModel!(poolRt, 's2'), { ok: true });
    expect(poolSetModel).toHaveBeenCalledTimes(2);
    expect(poolSetModel.mock.calls[1]?.[1]).toMatchObject({
      modelId: 'deepseek-flash(ch-b)',
      _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false },
    });
  });
});
