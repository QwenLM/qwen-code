/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { ApprovalMode, SessionSourceError } from '@qwen-code/qwen-code-core';
import { describe, expect, it, vi } from 'vitest';
import { InvalidClientIdError, SessionNotFoundError } from '../bridgeErrors.js';
import {
  makeBridge,
  makeChannel,
  SESS_A,
  WS_A,
} from '../internal/testUtils.js';
import {
  createSessionStatusReadCoordinator,
  SESSION_CONTEXT_CACHE_TTL_MS,
  SESSION_SOURCES_CACHE_TTL_MS,
  SessionStatusReadCache,
} from './session-status-read-cache.js';
import {
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  type ServeSessionContextStatus,
  type ServeSessionStatsStatus,
} from '../status.js';

function makeConfigOptions(
  workflowMode: string,
  language: string,
): SessionConfigOption[] {
  return [
    {
      id: 'workflow_mode',
      name: 'Workflow Mode',
      type: 'select',
      currentValue: workflowMode,
      options: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    },
    {
      id: 'output_language',
      name: 'Output Language',
      type: 'select',
      currentValue: language,
      options: [
        { value: 'en', name: 'English' },
        { value: 'zh', name: 'Chinese' },
      ],
    },
  ];
}

function readModelId(status: ServeSessionContextStatus): string | undefined {
  return (status.state.models as { currentModelId?: string } | undefined)
    ?.currentModelId;
}

function readModeId(status: ServeSessionContextStatus): string | undefined {
  return (status.state.modes as { currentModeId?: string } | undefined)
    ?.currentModeId;
}

function readConfigValue(
  status: ServeSessionContextStatus,
  id: string,
): string | undefined {
  const options = status.state.configOptions as
    | Array<{ id?: string; currentValue?: string }>
    | undefined;
  return options?.find((o) => o.id === id)?.currentValue;
}

function makeContextStatus(
  sessionId: string,
  overrides: {
    modelId?: string;
    modeId?: string;
    workflowMode?: string;
    language?: string;
    workspaceCwd?: string;
    recovery?: ServeSessionContextStatus['recovery'];
  } = {},
): ServeSessionContextStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: overrides.workspaceCwd ?? WS_A,
    canAcceptBackgroundNotifications: true,
    ...(overrides.recovery ? { recovery: overrides.recovery } : {}),
    state: {
      models: {
        currentModelId: overrides.modelId ?? 'qwen-max',
        availableModels: [
          { modelId: 'qwen-max', name: 'Qwen Max' },
          { modelId: 'qwen-plus', name: 'Qwen Plus' },
        ],
      },
      modes: {
        currentModeId: overrides.modeId ?? 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'yolo', name: 'YOLO' },
        ],
      },
      configOptions: makeConfigOptions(
        overrides.workflowMode ?? 'off',
        overrides.language ?? 'en',
      ),
    },
  };
}

function makeStatsStatus(
  sessionId: string,
  promptCount: number,
  totalTokens = promptCount * 100,
): ServeSessionStatsStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: WS_A,
    sessionStartTimeMs: 1_000,
    durationMs: 500,
    promptCount,
    models: {
      'qwen-max': {
        api: { totalRequests: promptCount, totalErrors: 0, totalLatencyMs: 50 },
        tokens: {
          prompt: totalTokens,
          candidates: 0,
          total: totalTokens,
          cached: 0,
          thoughts: 0,
        },
        timingSamples: [],
      },
    },
    sources: [],
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
  };
}

describe('bridge session status read cache (context, stats, sources)', () => {
  it('forwards every context item read to the owning child without caching content', async () => {
    const method = SERVE_STATUS_EXT_METHODS.sessionContextUsageItem;
    let reads = 0;
    const handle = makeChannel({
      extMethodImpl: async (name, params) => {
        if (name !== method) return {};
        return { ...params, item: { content: String(++reads) } };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const opts = {
        category: 'skills',
        itemKey: 'demo',
        part: 'body',
        maxBytes: 1024,
      } as const;
      for (const content of ['1', '2']) {
        await expect(
          bridge.getSessionContextUsageItem(sessionId, opts),
        ).resolves.toMatchObject({
          ...opts,
          sessionId,
          item: { content },
        });
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('invalidates context and stats on the same event bus when a branch settles', async () => {
    const actualFactoryModule = await import('./session-status-read-cache.js');
    const handle = makeChannel({
      extMethodImpl: async (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'branch-session-cache' }
          : {},
    });
    const invalidations: Array<[object, unknown]> = [];
    let readEventBus: ((sessionId: string) => object | undefined) | undefined;
    const actualFactory = createSessionStatusReadCoordinator;
    const factorySpy = vi
      .spyOn(actualFactoryModule, 'createSessionStatusReadCoordinator')
      .mockImplementation((deps) => {
        readEventBus = (sessionId) => deps.getEntry(sessionId)?.events;
        const cache = (deps.cache ??= new SessionStatusReadCache());
        const coordinator = actualFactory(deps);
        const actualInvalidate = cache.invalidate;
        cache.invalidate = (key, kinds) => {
          invalidations.push([key, kinds]);
          actualInvalidate.call(cache, key, kinds);
        };
        return coordinator;
      });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(factorySpy).toHaveBeenCalled();
      const eventBus = readEventBus?.(session.sessionId);
      expect(eventBus).toBeDefined();

      await bridge.branchSession(session.sessionId, { persistOnly: true });

      expect(
        invalidations.some(
          ([key, kinds]) =>
            key === eventBus &&
            Array.isArray(kinds) &&
            kinds.length === 2 &&
            kinds.includes('context') &&
            kinds.includes('stats'),
        ),
      ).toBe(true);
    } finally {
      await bridge.shutdown();
      factorySpy.mockRestore();
    }
  });

  it('coalesces concurrent reads into 1 RPC, hits TTL with 0 RPCs, and isolates returned clones', async () => {
    let now = 100_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseContext!: () => void;
    let releaseSources!: () => void;
    let contextGateOpen = false;
    let sourcesGateOpen = false;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = () => {
        contextGateOpen = true;
        resolve();
      };
    });
    const sourcesGate = new Promise<void>((resolve) => {
      releaseSources = () => {
        sourcesGateOpen = true;
        resolve();
      };
    });

    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        const sid = String(params['sessionId'] ?? SESS_A);
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          if (!contextGateOpen) await contextGate;
          return makeContextStatus(sid) as unknown as Record<string, unknown>;
        }
        if (method === 'qwen/session/sources/list') {
          if (!sourcesGateOpen) await sourcesGate;
          return {
            revision: 1,
            sources: [
              {
                sourceId: 'src-1',
                title: 'Spec',
                locator: { type: 'url', url: 'https://example.com' },
              },
            ],
          };
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const countMethod = (m: string) =>
      handle.agent.extMethodCalls.filter(({ method }) => method === m).length;

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      const ctxCalls = Array.from({ length: 10 }, () =>
        bridge.getSessionContextStatus(session.sessionId),
      );
      const srcCalls = Array.from({ length: 10 }, () =>
        bridge.getSessionSources(session.sessionId, {
          clientId: session.clientId,
        }),
      );
      await vi.waitFor(() => {
        expect(countMethod(SERVE_STATUS_EXT_METHODS.sessionContext)).toBe(1);
        expect(countMethod('qwen/session/sources/list')).toBe(1);
      });

      releaseContext();
      releaseSources();
      const [ctxResults, srcResults] = await Promise.all([
        Promise.all(ctxCalls),
        Promise.all(srcCalls),
      ]);

      // Mutate caller 0's objects to verify deep-clone isolation.
      ctxResults[0]!.state.configOptions!.pop();
      srcResults[0]!.sources.pop();
      expect(ctxResults[1]!.state.configOptions).toHaveLength(2);
      expect(srcResults[1]!.sources).toHaveLength(1);

      // Warm TTL hits issue 0 additional RPCs.
      now += SESSION_CONTEXT_CACHE_TTL_MS - 1;
      const warmCtx = await bridge.getSessionContextStatus(session.sessionId);
      const warmSrc = await bridge.getSessionSources(session.sessionId, {
        clientId: session.clientId,
      });
      expect(warmCtx.state.configOptions).toHaveLength(2);
      expect(warmSrc.sources).toHaveLength(1);
      expect(countMethod(SERVE_STATUS_EXT_METHODS.sessionContext)).toBe(1);
      expect(countMethod('qwen/session/sources/list')).toBe(1);

      // Untrusted clientId is rejected BEFORE hitting cached sources.
      await expect(
        bridge.getSessionSources(session.sessionId, { clientId: 'foreign' }),
      ).rejects.toBeInstanceOf(InvalidClientIdError);
      expect(countMethod('qwen/session/sources/list')).toBe(1);

      // Past context TTL (2s): context refreshes, sources (5s) still hits cache.
      now += 1;
      await bridge.getSessionContextStatus(session.sessionId);
      await bridge.getSessionSources(session.sessionId, {
        clientId: session.clientId,
      });
      expect(countMethod(SERVE_STATUS_EXT_METHODS.sessionContext)).toBe(2);
      expect(countMethod('qwen/session/sources/list')).toBe(1);

      // Past sources TTL (5s): sources refreshes.
      now += SESSION_SOURCES_CACHE_TTL_MS - SESSION_CONTEXT_CACHE_TTL_MS;
      await bridge.getSessionSources(session.sessionId, {
        clientId: session.clientId,
      });
      expect(countMethod('qwen/session/sources/list')).toBe(2);
    } finally {
      nowSpy.mockRestore();
      await bridge.shutdown();
    }
  });

  it('invalidates cached snapshots immediately on every write mutation and child event (read-your-own-writes)', async () => {
    // Freeze Date.now so TTL expiry can NEVER mask a missing invalidation hook.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    let modelId = 'qwen-max';
    let modeId = 'default';
    let workflowMode = 'off';
    let language = 'en';
    let workspaceCwd = WS_A;
    let promptCount = 1;
    let sourceRevision = 1;
    let sources: Array<Record<string, unknown>> = [];

    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        const sid = String(params['sessionId'] ?? SESS_A);
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return makeContextStatus(sid, {
            modelId,
            modeId,
            workflowMode,
            language,
            workspaceCwd,
          }) as unknown as Record<string, unknown>;
        }
        if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
          return makeStatsStatus(sid, promptCount) as unknown as Record<
            string,
            unknown
          >;
        }
        if (method === 'qwen/session/sources/list') {
          return { revision: sourceRevision, sources };
        }
        if (method === 'qwen/session/sources/upsert') {
          sourceRevision += 1;
          sources = [
            {
              sourceId: 'src-new',
              title: 'Added',
              locator: { type: 'url', url: 'https://example.com' },
            },
          ];
          return {
            revision: sourceRevision,
            source: sources[0],
            sources,
          };
        }
        if (method === 'qwen/session/sources/remove') {
          sourceRevision += 1;
          sources = [];
          return {
            revision: sourceRevision,
            removed: true,
            sources,
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          const prev = modeId;
          modeId = String(params['mode']);
          return { previous: prev, current: modeId };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionLanguage) {
          language = String(params['language']);
          return {
            language,
            outputLanguage: language,
            refreshed: true,
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.userLanguage) {
          language = String(params['language']);
          return { language, sessions: 1, failed: 0 };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionCd) {
          const previousCwd = workspaceCwd;
          workspaceCwd = String(params['path']);
          return { previousCwd, newCwd: workspaceCwd, warnings: [] };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
          modelId = 'qwen-reloaded';
          return { ok: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionModelUsage) {
          promptCount += 1;
          return { ok: true };
        }
        return {};
      },
    });
    (
      handle.agent as unknown as {
        unstable_setSessionModel: (req: {
          sessionId: string;
          modelId: string;
        }) => Promise<Record<string, unknown>>;
      }
    ).unstable_setSessionModel = async (req) => {
      modelId = req.modelId;
      return {};
    };
    handle.agent.setSessionConfigOption = async (req) => {
      if (req.configId === 'workflow_mode') {
        workflowMode = String(req.value);
      }
      return {
        configOptions: makeConfigOptions(workflowMode, language),
      };
    };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sid = session.sessionId;
      const clientCtx = { clientId: session.clientId };

      // Warm all three caches.
      expect(readModelId(await bridge.getSessionContextStatus(sid))).toBe(
        'qwen-max',
      );
      expect((await bridge.getSessionStatsStatus(sid)).promptCount).toBe(1);
      expect((await bridge.getSessionSources(sid, clientCtx)).revision).toBe(1);

      // 1. setSessionModel -> immediate context read-your-own-writes.
      await bridge.setSessionModel(
        sid,
        { sessionId: sid, modelId: 'qwen-plus' },
        clientCtx,
      );
      expect(readModelId(await bridge.getSessionContextStatus(sid))).toBe(
        'qwen-plus',
      );

      // 2. setSessionApprovalMode -> immediate context read-your-own-writes.
      await bridge.setSessionApprovalMode(
        sid,
        ApprovalMode.YOLO,
        { persist: false },
        clientCtx,
      );
      expect(readModeId(await bridge.getSessionContextStatus(sid))).toBe(
        'yolo',
      );

      // 3. setSessionConfigOption (workflow_mode) -> immediate context RYW.
      await bridge.setSessionConfigOption(
        sid,
        { sessionId: sid, configId: 'workflow_mode', value: 'on' },
        clientCtx,
      );
      expect(
        readConfigValue(
          await bridge.getSessionContextStatus(sid),
          'workflow_mode',
        ),
      ).toBe('on');

      // 4. setSessionLanguage -> immediate context RYW.
      await bridge.setSessionLanguage(
        sid,
        { language: 'zh', syncOutputLanguage: true },
        clientCtx,
      );
      expect(
        readConfigValue(
          await bridge.getSessionContextStatus(sid),
          'output_language',
        ),
      ).toBe('zh');

      // 5. setUserLanguage -> immediate context RYW.
      await bridge.setUserLanguage({
        language: 'en',
        syncOutputLanguage: true,
      });
      expect(
        readConfigValue(
          await bridge.getSessionContextStatus(sid),
          'output_language',
        ),
      ).toBe('en');

      // 6. changeSessionCwd -> immediate context RYW.
      const subDir = path.join(WS_A, 'sub');
      await bridge.changeSessionCwd(sid, { path: subDir }, clientCtx);
      expect((await bridge.getSessionContextStatus(sid)).workspaceCwd).toBe(
        subDir,
      );

      // 7. invokeWorkspaceCommand(workspaceReload) -> immediate context RYW.
      expect(readModelId(await bridge.getSessionContextStatus(sid))).toBe(
        'qwen-plus',
      );
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: WS_A },
      );
      expect(readModelId(await bridge.getSessionContextStatus(sid))).toBe(
        'qwen-reloaded',
      );

      // 8. upsertSessionSource & removeSessionSource -> immediate sources RYW.
      await bridge.upsertSessionSource(
        sid,
        {
          title: 'Added',
          locator: { type: 'url', url: 'https://example.com' },
        },
        clientCtx,
      );
      expect((await bridge.getSessionSources(sid, clientCtx)).revision).toBe(2);
      await bridge.removeSessionSource(sid, 'src-new', clientCtx);
      expect((await bridge.getSessionSources(sid, clientCtx)).revision).toBe(3);

      // 9. recordSessionModelUsage -> immediate stats RYW.
      await bridge.recordSessionModelUsage(sid, {
        model: 'qwen-plus',
        source: 'live',
        inputTokens: 10,
        outputTokens: 20,
        cachedTokens: 0,
        totalTokens: 30,
        durationMs: 10,
      });
      expect((await bridge.getSessionStatsStatus(sid)).promptCount).toBe(2);

      // 10. Child-pushed config_option_update -> immediate context invalidation.
      workflowMode = 'off';
      await handle.agentConnection.sessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: makeConfigOptions(workflowMode, language),
        },
      });
      expect(
        readConfigValue(
          await bridge.getSessionContextStatus(sid),
          'workflow_mode',
        ),
      ).toBe('off');

      // 11. Child-pushed usage_update -> immediate stats invalidation.
      promptCount = 3;
      await handle.agentConnection.sessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'usage_update', used: 300, size: 128_000 },
      });
      expect((await bridge.getSessionStatsStatus(sid)).promptCount).toBe(3);

      // 12. Child-pushed qwen/notify/session/sources-changed -> immediate sources invalidation.
      sourceRevision = 4;
      await handle.agentConnection.extNotification(
        'qwen/notify/session/sources-changed',
        { sessionId: sid, revision: 4 },
      );
      expect((await bridge.getSessionSources(sid, clientCtx)).revision).toBe(4);
    } finally {
      nowSpy.mockRestore();
      await bridge.shutdown();
    }
  });

  it('degrades to clean stale snapshots on busy timeout during an active prompt (including sibling session), but fails closed when idle, mutated, pending recovery, quarantined, non-timeout, or closed', async () => {
    let hangStatusRpcs = false;
    let throwSourceError = false;
    let throwRpcError = false;
    let promptsReleased = false;
    let releasePromptGate!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePromptGate = () => {
        promptsReleased = true;
        resolve();
      };
    });
    const startedPromptSessions = new Set<string>();
    let sessionCounter = 0;
    let recoverySessionId: string | undefined;
    const diagnostics: string[] = [];

    const handle = makeChannel({
      newSessionImpl: async () => ({
        sessionId: `sess-w4-${++sessionCounter}`,
      }),
      loadSessionImpl: async () => await new Promise(() => {}),
      promptImpl: async (req) => {
        startedPromptSessions.add(req.sessionId);
        if (!promptsReleased) {
          await promptGate;
        }
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (method, params) => {
        const sid = String(params['sessionId'] ?? '');
        if (
          method === SERVE_STATUS_EXT_METHODS.sessionContext ||
          method === SERVE_STATUS_EXT_METHODS.sessionStats ||
          method === 'qwen/session/sources/list'
        ) {
          if (throwSourceError && method === 'qwen/session/sources/list') {
            return {
              sourceError: {
                code: 'source_persistence_failed',
                message: 'disk full',
              },
            };
          }
          if (throwRpcError) {
            throw new RequestError(-32000, 'internal rpc error');
          }
          if (hangStatusRpcs) {
            return await new Promise<Record<string, unknown>>(() => {});
          }
          if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
            return makeContextStatus(sid, {
              ...(sid === recoverySessionId
                ? {
                    recovery: {
                      kind: 'interrupted_prompt',
                      canContinue: true,
                    },
                  }
                : {}),
            }) as unknown as Record<string, unknown>;
          }
          if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
            return makeStatsStatus(sid, 2) as unknown as Record<
              string,
              unknown
            >;
          }
          return {
            revision: 7,
            sources: [
              {
                sourceId: 's-keep',
                title: 'Cached',
                locator: { type: 'url', url: 'https://example.com' },
              },
            ],
          };
        }
        return {};
      },
    });

    handle.agent.setSessionConfigOption = async (req) => ({
      configOptions: makeConfigOptions(String(req.value), 'en'),
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
      initializeTimeoutMs: 60,
      sessionRestoreTimeoutMs: 40,
      quarantineDrainTimeoutMs: 5_000,
      onDiagnosticLine: (line) => diagnostics.push(line),
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const s3Recovery = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      recoverySessionId = s3Recovery.sessionId;

      // Warm clean snapshots on all three sessions.
      const ctx1 = await bridge.getSessionContextStatus(s1.sessionId);
      const stats1 = await bridge.getSessionStatsStatus(s1.sessionId);
      const src1 = await bridge.getSessionSources(s1.sessionId, {
        clientId: s1.clientId,
      });
      const ctx2 = await bridge.getSessionContextStatus(s2.sessionId);
      const ctx3 = await bridge.getSessionContextStatus(s3Recovery.sessionId);
      expect(ctx3.recovery?.canContinue).toBe(true);

      // 1. IDLE child + expired TTL + timeout -> strictly FAIL CLOSED.
      const realNow = Date.now.bind(Date);
      let clockOffset = SESSION_SOURCES_CACHE_TTL_MS + 100;
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realNow() + clockOffset);
      try {
        hangStatusRpcs = true;
        await expect(
          bridge.getSessionContextStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        await expect(
          bridge.getSessionStatsStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        await expect(
          bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId }),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);

        // 2. Start an active prompt on s1; while s1's prompt is running,
        // timeouts on s1 AND idle sibling s2 on the same child degrade to clean
        // stale snapshots within <=30s.
        const promptPromise = bridge.sendPrompt(
          s1.sessionId,
          { sessionId: s1.sessionId, prompt: [{ type: 'text', text: 'work' }] },
          undefined,
          { clientId: s1.clientId },
        );
        await vi.waitFor(() => {
          expect(startedPromptSessions.has(s1.sessionId)).toBe(true);
        });
        await expect(
          bridge.getSessionContextStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        await expect(
          bridge.getSessionStatsStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        hangStatusRpcs = false;
        expect(await bridge.getSessionContextStatus(s1.sessionId)).toEqual(
          ctx1,
        );
        expect(await bridge.getSessionStatsStatus(s1.sessionId)).toEqual(
          stats1,
        );
        clockOffset += SESSION_CONTEXT_CACHE_TTL_MS;
        hangStatusRpcs = true;

        await expect(
          bridge.getSessionContextStatus(s1.sessionId),
        ).resolves.toEqual(ctx1);
        await expect(
          bridge.getSessionStatsStatus(s1.sessionId),
        ).resolves.toEqual(stats1);
        await expect(
          bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId }),
        ).resolves.toEqual(src1);
        await expect(
          bridge.getSessionContextStatus(s2.sessionId),
        ).resolves.toEqual(ctx2);
        expect(
          diagnostics.some((line) =>
            line.includes('session status stale-on-busy fallback'),
          ),
        ).toBe(true);

        // 3. Non-timeout errors (SessionSourceError / RequestError) fail closed
        // even during an active prompt with clean snapshots.
        throwSourceError = true;
        await expect(
          bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId }),
        ).rejects.toBeInstanceOf(SessionSourceError);
        throwSourceError = false;

        throwRpcError = true;
        await expect(
          bridge.getSessionContextStatus(s1.sessionId),
        ).rejects.toMatchObject({
          code: -32000,
          message: 'internal rpc error',
        });
        throwRpcError = false;
        hangStatusRpcs = false;
        await bridge.getSessionContextStatus(s1.sessionId);
        await bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId });
        clockOffset += SESSION_SOURCES_CACHE_TTL_MS;
        hangStatusRpcs = true;

        // 4. Explicit mutation invalidates s2's context cache; subsequent
        // timeout during active prompt strictly FAILS CLOSED (never returns pre-mutation snapshot).
        await bridge.setSessionConfigOption(
          s2.sessionId,
          {
            sessionId: s2.sessionId,
            configId: 'workflow_mode',
            value: 'on',
          },
          { clientId: s2.clientId },
        );
        await expect(
          bridge.getSessionContextStatus(s2.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);

        // 5. Session with pending recovery that starts a prompt hard-invalidates
        // context; timeout fails closed rather than serving stale `canContinue: true`.
        // (Trigger s3 prompt start via sendPrompt — hang is still true on status RPCs.)
        const s3Prompt = bridge.sendPrompt(
          s3Recovery.sessionId,
          {
            sessionId: s3Recovery.sessionId,
            prompt: [{ type: 'text', text: 'resume' }],
          },
          undefined,
          { clientId: s3Recovery.clientId },
        );
        await vi.waitFor(() =>
          expect(startedPromptSessions.has(s3Recovery.sessionId)).toBe(true),
        );
        await expect(
          bridge.getSessionContextStatus(s3Recovery.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);

        // 6. Quarantined channel (overdue restore settlement) fails closed on
        // ALL THREE kinds even with an active prompt and clean non-invalidated
        // snapshots on s1!
        await expect(
          bridge.loadSession({
            sessionId: 'wedged-restore',
            workspaceCwd: WS_A,
          }),
        ).rejects.toThrow(/timed out/i);
        await vi.waitFor(() => {
          expect(bridge.getQuarantinedChannels?.()).toHaveLength(1);
        });
        await expect(
          bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId }),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        await expect(
          bridge.getSessionStatsStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);
        await expect(
          bridge.getSessionContextStatus(s1.sessionId),
        ).rejects.toBeInstanceOf(BridgeTimeoutError);

        // Unblock prompts and settle cleanly.
        hangStatusRpcs = false;
        releasePromptGate();
        await Promise.allSettled([promptPromise, s3Prompt]);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('clears cache on session close and channel exit so torn-down sessions fail closed immediately', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        const sid = String(params['sessionId'] ?? SESS_A);
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return makeContextStatus(sid) as unknown as Record<string, unknown>;
        }
        if (method === 'qwen/session/sources/list') {
          return { revision: 1, sources: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      await bridge.getSessionContextStatus(s1.sessionId);
      await bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId });
      await bridge.getSessionContextStatus(s2.sessionId);

      // Closing s1 immediately rejects subsequent reads with SessionNotFoundError.
      await bridge.closeSession(s1.sessionId, { clientId: s1.clientId });
      await expect(
        bridge.getSessionContextStatus(s1.sessionId),
      ).rejects.toBeInstanceOf(SessionNotFoundError);
      await expect(
        bridge.getSessionSources(s1.sessionId, { clientId: s1.clientId }),
      ).rejects.toBeInstanceOf(SessionNotFoundError);

      // Abrupt channel exit clears remaining session cache immediately.
      handle.crash({ exitCode: 1, signalCode: null });
      await vi.waitFor(async () => {
        await expect(
          bridge.getSessionContextStatus(s2.sessionId),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('reports control RPC success and timeout outcomes to onControlRpcOutcome without disrupting callers', async () => {
    let hangNext = false;
    const outcomes: Array<{ timedOut: boolean }> = [];
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (hangNext) {
          return await new Promise<never>(() => {});
        }
        const sid = String(params['sessionId'] ?? SESS_A);
        if (method === SERVE_STATUS_EXT_METHODS.sessionResources) {
          return { resources: [] };
        }
        return makeContextStatus(sid) as unknown as Record<string, unknown>;
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 40,
      onControlRpcOutcome: (outcome) => {
        outcomes.push(outcome);
        throw new Error('diagnostic listener failure');
      },
    });
    try {
      const s = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.getSessionResourcesStatus(s.sessionId);
      hangNext = true;
      await expect(
        bridge.getSessionResourcesStatus(s.sessionId),
      ).rejects.toBeInstanceOf(BridgeTimeoutError);
      expect(outcomes).toEqual([{ timedOut: false }, { timedOut: true }]);
    } finally {
      await bridge.shutdown();
    }
  });
});
