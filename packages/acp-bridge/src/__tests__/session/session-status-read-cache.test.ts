/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_CONTEXT_CACHE_TTL_MS,
  SESSION_SOURCES_CACHE_TTL_MS,
  SESSION_STATS_CACHE_TTL_MS,
  SESSION_STATUS_STALE_MAX_AGE_MS,
  SessionStatusReadCache,
  createSessionStatusReadCoordinator,
  isTransientBusyStatusError,
  isWorkspaceContextInvalidatingMethod,
  sessionStatusMutationKindsForControlMethod,
  type SessionStatusReadChannelLike,
  type SessionStatusReadEntryLike,
} from '../../session-status-read-cache.js';
import { BridgeTimeoutError, SERVE_CONTROL_EXT_METHODS } from '../../status.js';

interface TestContext {
  model: string;
  recovery?: { kind: string; canContinue: boolean };
  state: { configOptions: Array<{ id: string; currentValue: string }> };
}

interface TestSources {
  revision: number;
  sources: Array<{ sourceId: string; label: string }>;
}

interface TestStats {
  promptCount: number;
  tokens: number;
}

describe('SessionStatusReadCache', () => {
  it('enforces independent per-kind TTLs (context 2s, stats 2s, sources 5s)', async () => {
    let clock = 10_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = {};

    const fetchContext = vi
      .fn<() => Promise<TestContext>>()
      .mockResolvedValueOnce({
        model: 'm-1',
        state: {
          configOptions: [{ id: 'workflow_mode', currentValue: 'off' }],
        },
      })
      .mockResolvedValueOnce({
        model: 'm-2',
        state: { configOptions: [{ id: 'workflow_mode', currentValue: 'on' }] },
      });
    const fetchStats = vi
      .fn<() => Promise<TestStats>>()
      .mockResolvedValueOnce({ promptCount: 1, tokens: 100 })
      .mockResolvedValueOnce({ promptCount: 2, tokens: 200 });
    const fetchSources = vi
      .fn<() => Promise<TestSources>>()
      .mockResolvedValueOnce({
        revision: 1,
        sources: [{ sourceId: 's1', label: 'A' }],
      })
      .mockResolvedValueOnce({
        revision: 2,
        sources: [{ sourceId: 's2', label: 'B' }],
      });

    await expect(
      cache.get(entry, 'context', fetchContext),
    ).resolves.toMatchObject({ model: 'm-1' });
    await expect(cache.get(entry, 'stats', fetchStats)).resolves.toEqual({
      promptCount: 1,
      tokens: 100,
    });
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 1 });

    // Just before 2,000 ms: all three hit cache with zero extra RPCs.
    clock += SESSION_CONTEXT_CACHE_TTL_MS - 1;
    await cache.get(entry, 'context', fetchContext);
    await cache.get(entry, 'stats', fetchStats);
    await cache.get(entry, 'sources', fetchSources);
    expect(fetchContext).toHaveBeenCalledTimes(1);
    expect(fetchStats).toHaveBeenCalledTimes(1);
    expect(fetchSources).toHaveBeenCalledTimes(1);

    // At 2,000 ms: context and stats expire, sources (5,000 ms) still hits cache.
    clock += 1;
    await expect(
      cache.get(entry, 'context', fetchContext),
    ).resolves.toMatchObject({ model: 'm-2' });
    await expect(cache.get(entry, 'stats', fetchStats)).resolves.toEqual({
      promptCount: 2,
      tokens: 200,
    });
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 1 });
    expect(fetchContext).toHaveBeenCalledTimes(2);
    expect(fetchStats).toHaveBeenCalledTimes(2);
    expect(fetchSources).toHaveBeenCalledTimes(1);

    // At 4,999 ms from initial sources fetch: still warm. At 5,000 ms: expires.
    clock += SESSION_SOURCES_CACHE_TTL_MS - SESSION_CONTEXT_CACHE_TTL_MS - 1;
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 1 });
    expect(fetchSources).toHaveBeenCalledTimes(1);

    clock += 1;
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 2 });
    expect(fetchSources).toHaveBeenCalledTimes(2);
    expect(SESSION_STATS_CACHE_TTL_MS).toBe(2_000);
  });

  it('coalesces 20 concurrent calls into one RPC and returns isolated deep clones', async () => {
    const cache = new SessionStatusReadCache();
    const entry = {};
    let resolveRpc!: (value: TestContext) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<TestContext>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const calls = Array.from({ length: 20 }, () =>
      cache.get(entry, 'context', fetcher),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);

    const raw: TestContext = {
      model: 'qwen-max',
      state: { configOptions: [{ id: 'workflow_mode', currentValue: 'on' }] },
    };
    resolveRpc(raw);
    const results = await Promise.all(calls);
    expect(results).toHaveLength(20);

    // Mutating caller 0's result (e.g. route-layer redaction or caller mutation)
    // and mutating the raw producer object must not poison sibling callers or
    // subsequent cached reads.
    results[0]!.state.configOptions.pop();
    raw.state.configOptions[0]!.currentValue = 'mutated';

    expect(results[1]!.state.configOptions).toEqual([
      { id: 'workflow_mode', currentValue: 'on' },
    ]);
    const nextHit = await cache.get(entry, 'context', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(nextHit.state.configOptions).toEqual([
      { id: 'workflow_mode', currentValue: 'on' },
    ]);

    // The TTL-hit branch clones too: a caller mutating its own warm result
    // must not corrupt the snapshot for the rest of the window.
    nextHit.state.configOptions.push({ id: 'leak', currentValue: 'leak' });
    nextHit.model = 'leaked-model';
    const afterMutatedHit = await cache.get(entry, 'context', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(afterMutatedHit.model).toBe('qwen-max');
    expect(afterMutatedHit.state.configOptions).toEqual([
      { id: 'workflow_mode', currentValue: 'on' },
    ]);
  });

  it('prevents stale pre-mutation in-flight RPCs from writing back and invalidates both before and after withInvalidation', async () => {
    let clock = 10_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = {};

    let resolvePreWrite!: (value: TestSources) => void;
    let resolveDuringWrite!: (value: TestSources) => void;
    const fetchSources = vi
      .fn<() => Promise<TestSources>>()
      .mockResolvedValueOnce({ revision: 1, sources: [] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreWrite = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDuringWrite = resolve;
          }),
      )
      .mockResolvedValueOnce({
        revision: 2,
        sources: [{ sourceId: 'new', label: 'Fresh' }],
      });

    // Warm cache with revision 1.
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 1 });

    // Start a write via withInvalidation. Even while the write is pending,
    // pre-write cache must already be invalidated so concurrent reads hit RPC.
    let rejectWrite!: (err: Error) => void;
    const writePromise = cache.withInvalidation(
      entry,
      'sources',
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject;
        }),
    );

    const midWriteRead = cache.get(entry, 'sources', fetchSources);
    expect(fetchSources).toHaveBeenCalledTimes(2);
    resolvePreWrite({ revision: 1, sources: [] });
    await expect(midWriteRead).resolves.toMatchObject({ revision: 1 });

    // Advance past TTL so a racing read starts RPC #3 while the write is still
    // in flight; then the write settles (even with error!).
    clock += SESSION_SOURCES_CACHE_TTL_MS;
    const racingRead = cache.get(entry, 'sources', fetchSources);
    expect(fetchSources).toHaveBeenCalledTimes(3);
    rejectWrite(new Error('write timed out on wire'));
    await expect(writePromise).rejects.toThrow('write timed out on wire');

    // `finally` invalidated again so the racing read cannot poison the cache
    // and the immediate post-write read must issue a fresh RPC.
    const postWriteRead = cache.get(entry, 'sources', fetchSources);
    expect(fetchSources).toHaveBeenCalledTimes(4);
    await expect(postWriteRead).resolves.toMatchObject({ revision: 2 });

    // Late resolution of the racing read must not overwrite revision 2.
    resolveDuringWrite({ revision: 1, sources: [] });
    await expect(racingRead).resolves.toMatchObject({ revision: 1 });
    await expect(
      cache.get(entry, 'sources', fetchSources),
    ).resolves.toMatchObject({ revision: 2 });
    expect(fetchSources).toHaveBeenCalledTimes(4);
  });

  it('serves clean stale snapshot on busy timeout within <=30s window, logs once for coalesced callers, and fails closed past 30s', async () => {
    let clock = 1_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = {};
    const onStaleFallback = vi.fn();

    const clean: TestContext = {
      model: 'qwen-max',
      state: { configOptions: [{ id: 'workflow_mode', currentValue: 'on' }] },
    };
    const timeoutErr = new BridgeTimeoutError(
      'qwen/status/session/context',
      10_000,
    );
    let rejectFirstTimeout!: (err: unknown) => void;

    const fetcher = vi
      .fn<() => Promise<TestContext>>()
      .mockResolvedValueOnce(clean)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirstTimeout = reject;
          }),
      )
      .mockRejectedValueOnce(timeoutErr)
      .mockRejectedValueOnce(timeoutErr);

    // T=1_000: warm clean snapshot.
    await expect(cache.get(entry, 'context', fetcher)).resolves.toEqual(clean);

    // T=3_000 (TTL expired): 5 concurrent callers share 1 timed-out RPC.
    clock = 3_000;
    const busyOpts = {
      canServeStaleOnError: (err: unknown) => isTransientBusyStatusError(err),
      onStaleFallback,
    };
    const coalesced = Array.from({ length: 5 }, () =>
      cache.get(entry, 'context', fetcher, busyOpts),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);

    // T=13_000 (age = 12_000 <= 30_000): timeout triggers clean stale fallback.
    clock = 13_000;
    rejectFirstTimeout(timeoutErr);
    const staleResults = await Promise.all(coalesced);
    expect(staleResults).toEqual([clean, clean, clean, clean, clean]);
    // 5 coalesced callers emit only 1 diagnostic fallback event.
    expect(onStaleFallback).toHaveBeenCalledTimes(1);
    expect(onStaleFallback).toHaveBeenCalledWith({
      kind: 'context',
      ageMs: 12_000,
      error: timeoutErr,
    });
    // Returned stale objects are still isolated clones.
    staleResults[0]!.state.configOptions.pop();
    expect(staleResults[1]!.state.configOptions).toHaveLength(1);

    // Exact 30,000 ms boundary (cachedAt=1_000, now=31_000): still allowed,
    // AND stale fallback did NOT extend expiresAt so a fresh probe RPC fires.
    clock = 1_000 + SESSION_STATUS_STALE_MAX_AGE_MS;
    await expect(
      cache.get(entry, 'context', fetcher, busyOpts),
    ).resolves.toEqual(clean);
    expect(fetcher).toHaveBeenCalledTimes(3);

    // 30,001 ms (cachedAt was NOT extended by prior stale fallbacks!): fail closed.
    clock = 1_000 + SESSION_STATUS_STALE_MAX_AGE_MS + 1;
    await expect(cache.get(entry, 'context', fetcher, busyOpts)).rejects.toBe(
      timeoutErr,
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('distinguishes expired from invalidatedByMutation and fails closed after mutation or delete', async () => {
    let clock = 5_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = {};
    const timeoutErr = new BridgeTimeoutError(
      'qwen/status/session/context',
      10_000,
    );
    const busyOpts = {
      canServeStaleOnError: (err: unknown) => isTransientBusyStatusError(err),
    };

    const fetcher = vi
      .fn<() => Promise<TestContext>>()
      .mockResolvedValueOnce({
        model: 'old-model',
        state: { configOptions: [] },
      })
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce({
        model: 'new-model',
        state: { configOptions: [] },
      })
      .mockRejectedValueOnce(timeoutErr);

    await cache.get(entry, 'context', fetcher, busyOpts);

    cache.invalidate(entry, 'context');
    clock += 1_000;
    await expect(cache.get(entry, 'context', fetcher, busyOpts)).rejects.toBe(
      timeoutErr,
    );

    // Once a post-mutation RPC succeeds, clean stale fallback is re-armed.
    await expect(
      cache.get(entry, 'context', fetcher, busyOpts),
    ).resolves.toMatchObject({
      model: 'new-model',
    });

    // After delete() (session close / channel exit), timeout must fail closed.
    cache.delete(entry);
    clock += 500;
    await expect(cache.get(entry, 'context', fetcher, busyOpts)).rejects.toBe(
      timeoutErr,
    );
  });

  it('never uses pre-prompt context on timeout, with or without pending recovery', async () => {
    let clock = 10_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const withRecoveryEntry = {};
    const cleanEntry = {};
    const timeoutErr = new BridgeTimeoutError(
      'qwen/status/session/context',
      10_000,
    );
    const busyOpts = {
      canServeStaleOnError: (err: unknown) => isTransientBusyStatusError(err),
    };

    const fetchWithRecovery = vi
      .fn<() => Promise<TestContext>>()
      .mockResolvedValueOnce({
        model: 'm-1',
        recovery: { kind: 'interrupted_prompt', canContinue: true },
        state: { configOptions: [] },
      })
      .mockRejectedValueOnce(timeoutErr);
    const fetchClean = vi
      .fn<() => Promise<TestContext>>()
      .mockResolvedValueOnce({
        model: 'm-1',
        state: { configOptions: [] },
      })
      .mockRejectedValueOnce(timeoutErr);

    await cache.get(withRecoveryEntry, 'context', fetchWithRecovery, busyOpts);
    await cache.get(cleanEntry, 'context', fetchClean, busyOpts);

    cache.onPromptStart(withRecoveryEntry);
    cache.onPromptStart(cleanEntry);
    clock += 500;

    // Session with pending recovery must NEVER serve stale recovery during a prompt.
    await expect(
      cache.get(withRecoveryEntry, 'context', fetchWithRecovery, busyOpts),
    ).rejects.toBe(timeoutErr);

    await expect(
      cache.get(cleanEntry, 'context', fetchClean, busyOpts),
    ).rejects.toBe(timeoutErr);
    expect(fetchClean).toHaveBeenCalledTimes(2);
  });

  it('routes all session event types to the exact cache slots without cross-invalidating unrelated kinds', async () => {
    const cache = new SessionStatusReadCache({ now: () => 1_000 });
    const entry = {};
    let ctxVersion = 0;
    let statsVersion = 0;
    let sourcesVersion = 0;
    const fetchCtx = vi.fn(async () => ({ v: ++ctxVersion }));
    const fetchStats = vi.fn(async () => ({ v: ++statsVersion }));
    const fetchSources = vi.fn(async () => ({ v: ++sourcesVersion }));

    const warmAll = async () => {
      await cache.get(entry, 'context', fetchCtx);
      await cache.get(entry, 'stats', fetchStats);
      await cache.get(entry, 'sources', fetchSources);
    };
    await warmAll();

    // Context-only events invalidate context without touching stats or sources.
    const contextEvents = [
      { type: 'model_switched', data: {} },
      { type: 'approval_mode_changed', data: {} },
      { type: 'language_changed', data: {} },
      { type: 'session_cwd_changed', data: {} },
      { type: 'settings_changed', data: {} },
      { type: 'extensions_changed', data: {} },
      { type: 'mcp_server_changed', data: {} },
      { type: 'mcp_server_added', data: {} },
      { type: 'mcp_server_removed', data: {} },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'session_info_update',
            _meta: { contextSummaryCount: 10 },
          },
        },
      },
      {
        type: 'session_update',
        data: {
          update: { sessionUpdate: 'config_option_update', configOptions: [] },
        },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: 'yolo',
          },
        },
      },
    ];
    for (const event of contextEvents) {
      const prevCtx = fetchCtx.mock.calls.length;
      const prevStats = fetchStats.mock.calls.length;
      const prevSources = fetchSources.mock.calls.length;
      cache.onEvent(entry, event);
      await warmAll();
      expect(fetchCtx.mock.calls.length).toBe(prevCtx + 1);
      expect(fetchStats.mock.calls.length).toBe(prevStats);
      expect(fetchSources.mock.calls.length).toBe(prevSources);
    }

    // source_changed invalidates only sources.
    const prevCtxBeforeSource = fetchCtx.mock.calls.length;
    const prevStatsBeforeSource = fetchStats.mock.calls.length;
    const prevSourcesBeforeSource = fetchSources.mock.calls.length;
    cache.onEvent(entry, { type: 'source_changed', data: {} });
    await warmAll();
    expect(fetchSources.mock.calls.length).toBe(prevSourcesBeforeSource + 1);
    expect(fetchCtx.mock.calls.length).toBe(prevCtxBeforeSource);
    expect(fetchStats.mock.calls.length).toBe(prevStatsBeforeSource);

    // Usage changes revoke even the fallback snapshot.
    const prevCtxBeforeUsage = fetchCtx.mock.calls.length;
    const prevStatsBeforeUsage = fetchStats.mock.calls.length;
    const prevSourcesBeforeUsage = fetchSources.mock.calls.length;
    cache.onEvent(entry, {
      type: 'session_update',
      data: { update: { sessionUpdate: 'usage_update', used: 50, size: 100 } },
    });
    const timeoutErr = new BridgeTimeoutError('stats', 10_000);
    await expect(
      cache.get(entry, 'stats', () => Promise.reject(timeoutErr), {
        canServeStaleOnError: (err) => isTransientBusyStatusError(err),
      }),
    ).rejects.toBe(timeoutErr);
    await warmAll();
    expect(fetchStats.mock.calls.length).toBe(prevStatsBeforeUsage + 1);
    expect(fetchCtx.mock.calls.length).toBe(prevCtxBeforeUsage);
    expect(fetchSources.mock.calls.length).toBe(prevSourcesBeforeUsage);

    // Streaming frames carry usage only in `_meta`, one level below `data`.
    const prevCtxBeforeMeta = fetchCtx.mock.calls.length;
    const prevStatsBeforeMeta = fetchStats.mock.calls.length;
    const prevSourcesBeforeMeta = fetchSources.mock.calls.length;
    cache.onEvent(entry, {
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { usage: { inputTokens: 1 } },
        },
      },
    });
    await expect(
      cache.get(entry, 'stats', () => Promise.reject(timeoutErr), {
        canServeStaleOnError: (err) => isTransientBusyStatusError(err),
      }),
    ).rejects.toBe(timeoutErr);
    await warmAll();
    expect(fetchStats.mock.calls.length).toBe(prevStatsBeforeMeta + 1);
    expect(fetchCtx.mock.calls.length).toBe(prevCtxBeforeMeta);
    expect(fetchSources.mock.calls.length).toBe(prevSourcesBeforeMeta);

    // turn_complete / session_rewound / session_messages_deleted invalidate context + stats (not sources).
    for (const type of [
      'prompt_cancelled',
      'turn_complete',
      'turn_error',
      'session_messages_deleted',
      'session_rewound',
    ]) {
      const c = fetchCtx.mock.calls.length;
      const s = fetchStats.mock.calls.length;
      const src = fetchSources.mock.calls.length;
      cache.onEvent(entry, { type, data: {} });
      await warmAll();
      expect(fetchCtx.mock.calls.length).toBe(c + 1);
      expect(fetchStats.mock.calls.length).toBe(s + 1);
      expect(fetchSources.mock.calls.length).toBe(src);
    }

    // session_closed / session_died clear every slot.
    for (const type of ['session_closed', 'session_died']) {
      const c = fetchCtx.mock.calls.length;
      const s = fetchStats.mock.calls.length;
      const src = fetchSources.mock.calls.length;
      cache.onEvent(entry, { type, data: {} });
      await warmAll();
      expect(fetchCtx.mock.calls.length).toBe(c + 1);
      expect(fetchStats.mock.calls.length).toBe(s + 1);
      expect(fetchSources.mock.calls.length).toBe(src + 1);
    }
  });

  it('classifies mutation control methods and workspace context-invalidating methods accurately', () => {
    expect(
      sessionStatusMutationKindsForControlMethod('qwen/session/sources/upsert'),
    ).toEqual(['sources']);
    expect(
      sessionStatusMutationKindsForControlMethod('qwen/session/sources/remove'),
    ).toEqual(['sources']);
    expect(
      sessionStatusMutationKindsForControlMethod(
        SERVE_CONTROL_EXT_METHODS.sessionModelUsage,
      ),
    ).toEqual(['stats']);
    expect(
      sessionStatusMutationKindsForControlMethod(
        SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript,
      ),
    ).toEqual(['stats']);
    expect(
      sessionStatusMutationKindsForControlMethod(
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
      ),
    ).toEqual(['context']);
    expect(
      sessionStatusMutationKindsForControlMethod(
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
      ),
    ).toEqual(['context']);
    expect(
      sessionStatusMutationKindsForControlMethod('qwen/session/sources/list'),
    ).toBeUndefined();

    expect(
      isWorkspaceContextInvalidatingMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
      ),
    ).toBe(true);
    expect(
      isWorkspaceContextInvalidatingMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      ),
    ).toBe(true);
    expect(
      isWorkspaceContextInvalidatingMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
      ),
    ).toBe(true);
    expect(
      isWorkspaceContextInvalidatingMethod('qwen/permissions/setRules'),
    ).toBe(true);
    // Pins removal and misrouting of every current member. The inline list is
    // test-local, so it does not detect a member added to the production set.
    const workspaceContextMethods = [
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
      SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
      'qwen/permissions/setRules',
    ];
    expect(new Set(workspaceContextMethods).size).toBe(12);
    for (const method of workspaceContextMethods) {
      expect({
        method,
        invalidates: isWorkspaceContextInvalidatingMethod(method),
      }).toEqual({ method, invalidates: true });
    }
    for (const method of [
      SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
      SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan,
      'qwen/control/workspace/unknown-command',
      'qwen/session/sources/list',
    ]) {
      expect({
        method,
        invalidates: isWorkspaceContextInvalidatingMethod(method),
      }).toEqual({ method, invalidates: false });
    }
  });

  it('bypasses warm TTL cache when session is closing, activeWorkCloseInFlight, or channel transportFailed', async () => {
    const channelToken = {};
    const entry: {
      -readonly [K in keyof SessionStatusReadEntryLike]: SessionStatusReadEntryLike[K];
    } = {
      sessionId: 'sess-bypass',
      events: {},
      channel: channelToken,
      connection: { extMethod: vi.fn(async () => ({})) },
      closing: false,
      activeWorkCloseInFlight: false,
    };
    let busy = false;
    const makeChannelInfo = (channel: object) => ({
      channel,
      sessionIds: new Set([entry.sessionId]),
      harness: { isDying: false, transportFailed: false },
    });
    let channelInfo = makeChannelInfo(channelToken);

    let clock = 1000;
    let trusted = true;
    let shuttingDown = false;
    const coordinator = createSessionStatusReadCoordinator({
      isTrustedOwner: () => trusted,
      hasDaemonOwnedWork: () => busy,
      getEntry: (id) => (id === entry.sessionId ? entry : undefined),
      allEntries: () => [entry],
      getChannelInfo: () => channelInfo as SessionStatusReadChannelLike,
      getTransportClosedReject: () => new Promise<never>(() => {}),
      resolveTrustedClientId: (_e, cid) => cid,
      standaloneWorkingDirectoryMissingError: () =>
        new RequestError(-32602, 'missing'),
      defaultTimeoutMs: 1_000,
      isChannelCondemned: () => false,
      isShuttingDown: () => shuttingDown,
      isStandaloneSourceType: () => false,
      cache: new SessionStatusReadCache({ now: () => clock }),
    });

    let calls = 0;
    const fetcher = vi.fn(async () => ({ rev: ++calls }));

    // Warm snapshot and verify hit while healthy.
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 1 });
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    trusted = false;
    busy = true;
    const timeout = new BridgeTimeoutError('sources', 1000);
    await expect(
      coordinator.read(entry.sessionId, 'sources', async () => {
        throw timeout;
      }),
    ).rejects.toBe(timeout);
    trusted = true;
    const warm = () =>
      coordinator.read(entry.sessionId, 'sources', async () => ({ rev: 1 }));
    for (const revoke of [
      () => {
        trusted = false;
      },
      () => coordinator.invalidate(entry.events, 'sources'),
      // A worktree hand-back moves the session to another child mid-read.
      () => {
        channelInfo = makeChannelInfo({});
      },
    ]) {
      await warm();
      clock += SESSION_SOURCES_CACHE_TTL_MS;
      const pending = coordinator.read(entry.sessionId, 'sources', async () => {
        throw timeout;
      });
      revoke();
      await expect(pending).rejects.toBe(timeout);
      trusted = true;
      channelInfo = makeChannelInfo(channelToken);
    }
    await warm();
    // transportFailed must bypass warm cache.
    channelInfo.harness.transportFailed = true;
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 2 });
    channelInfo.harness.transportFailed = false;

    await warm();
    // closing must bypass warm cache.
    entry.closing = true;
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 3 });
    entry.closing = false;

    await warm();
    // activeWorkCloseInFlight must bypass warm cache.
    entry.activeWorkCloseInFlight = true;
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 4 });
    entry.activeWorkCloseInFlight = false;

    await warm();
    // A workspace-change fence must bypass warm cache.
    entry.workspaceChangeFence = { revision: 1 };
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 5 });
    entry.workspaceChangeFence = undefined;

    await warm();
    // Shutdown must bypass warm cache.
    shuttingDown = true;
    await expect(
      coordinator.read(entry.sessionId, 'sources', fetcher),
    ).resolves.toEqual({ rev: 6 });
    shuttingDown = false;
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('settles the tracked tail and drops context+stats on both the resolve and reject arms', async () => {
    const cache = new SessionStatusReadCache({ now: () => 1_000 });
    const key = {};
    const fetchCtx = vi.fn(async () => ({ n: 'ctx' }));
    const fetchStats = vi.fn(async () => ({ n: 'stats' }));
    const fetchSources = vi.fn(async () => ({ n: 'sources' }));
    const warm = async () => {
      await cache.get(key, 'context', fetchCtx);
      await cache.get(key, 'stats', fetchStats);
      await cache.get(key, 'sources', fetchSources);
    };

    for (const settle of ['resolve', 'reject'] as const) {
      await warm();
      const before = [
        fetchCtx.mock.calls.length,
        fetchStats.mock.calls.length,
        fetchSources.mock.calls.length,
      ];
      const tracked =
        settle === 'resolve'
          ? Promise.resolve('done')
          : Promise.reject(new Error('turn failed'));
      const tail = cache.invalidateOnSettle(tracked, key);
      // The queue tail must resolve on both arms, or later admissions stall.
      await expect(tail).resolves.toBeUndefined();
      await warm();
      expect(fetchCtx.mock.calls.length).toBe(before[0]! + 1);
      expect(fetchStats.mock.calls.length).toBe(before[1]! + 1);
      // Sources are untouched by turn settlement.
      expect(fetchSources.mock.calls.length).toBe(before[2]!);
    }
  });

  it('fails closed when the read deadline exceeds the stale window, as documented', async () => {
    // The read waits `defaultTimeoutMs`; the snapshot ages by that whole wait.
    // With a deadline above SESSION_STATUS_STALE_MAX_AGE_MS no snapshot can
    // still be inside the window at failure time.
    let clock = 1_000;
    const deadlineMs = SESSION_STATUS_STALE_MAX_AGE_MS + 1_000;
    const channelToken = {};
    const entry: SessionStatusReadEntryLike = {
      sessionId: 'long-deadline',
      events: {},
      channel: channelToken,
      connection: { extMethod: async () => ({}) },
      closing: false,
      activeWorkCloseInFlight: false,
    };
    const info: SessionStatusReadChannelLike = {
      channel: channelToken,
      sessionIds: new Set([entry.sessionId]),
      harness: { isDying: false, transportFailed: false },
    };
    const coordinator = createSessionStatusReadCoordinator({
      hasDaemonOwnedWork: () => true,
      getEntry: () => entry,
      allEntries: () => [entry],
      getChannelInfo: () => info,
      getTransportClosedReject: () => new Promise<never>(() => {}),
      resolveTrustedClientId: (_e, cid) => cid,
      standaloneWorkingDirectoryMissingError: () =>
        new RequestError(-32602, 'missing'),
      defaultTimeoutMs: deadlineMs,
      isChannelCondemned: () => false,
      isShuttingDown: () => false,
      isStandaloneSourceType: () => false,
      cache: new SessionStatusReadCache({ now: () => clock }),
    });

    await coordinator.read(entry.sessionId, 'context', async () => ({
      model: 'warm',
    }));
    const timeout = new BridgeTimeoutError('context', deadlineMs);
    clock += deadlineMs;
    await expect(
      coordinator.read(entry.sessionId, 'context', async () => {
        throw timeout;
      }),
    ).rejects.toBe(timeout);

    // Positive control: the same geometry inside the window does fall back,
    // so the refusal above is the window, not a broken fixture.
    clock = 1_000;
    await coordinator.read(entry.sessionId, 'context', async () => ({
      model: 'warm',
    }));
    clock += SESSION_CONTEXT_CACHE_TTL_MS;
    await expect(
      coordinator.read(entry.sessionId, 'context', async () => {
        throw timeout;
      }),
    ).resolves.toEqual({ model: 'warm' });
  });

  it('revokes the snapshot on a definitive child error so a later busy timeout cannot serve pre-error data', async () => {
    let clock = 1_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const key = {};
    const timeout = new BridgeTimeoutError('context', 10_000);
    const definitive = new RequestError(-32000, 'partially applied');
    const opts = {
      canServeStaleOnError: (error: unknown) =>
        isTransientBusyStatusError(error),
    };
    const warm = () =>
      cache.get(key, 'context', async () => ({ model: 'clean' }), opts);
    const failWith = (error: unknown) =>
      cache.get(
        key,
        'context',
        async () => {
          throw error;
        },
        opts,
      );

    // Positive control: with a transient first failure the same fixture does
    // fall back, so the stale arming itself is proven.
    await warm();
    clock += SESSION_CONTEXT_CACHE_TTL_MS;
    await expect(failWith(timeout)).resolves.toEqual({ model: 'clean' });

    // A definitive failure must revoke the snapshot, not merely surface.
    await warm();
    clock += SESSION_CONTEXT_CACHE_TTL_MS;
    await expect(failWith(definitive)).rejects.toBe(definitive);
    // Still inside the 30 s window: a later busy timeout must propagate
    // rather than serve data captured before the definitive error.
    await expect(failWith(timeout)).rejects.toBe(timeout);
  });
});
