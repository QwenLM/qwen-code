/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A, WS_B } from './internal/testUtils.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from './bridgeOptions.js';
import type { AcpSessionBridge } from './bridgeTypes.js';
import {
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
} from './bridgeTypes.js';
import {
  SAME_HOST_STAGING_CAPABILITY_META_KEY,
  STAGED_LOAD_REPLAY_META_KEY,
  STAGED_WRITE_META_KEY,
  parseSameHostStagingCapability,
  writeStagedPayload,
} from './utils/same-host-staging.js';
import {
  SERVE_STATUS_EXT_METHODS,
  type ServeSessionWorkflowTaskStatus,
} from './status.js';

describe('ACP bridge file capabilities', () => {
  let bridge: AcpSessionBridge | undefined;

  afterEach(async () => {
    await bridge?.shutdown();
    bridge = undefined;
  });

  it('delegates reads to the ACP client by default', async () => {
    const handle = makeChannel();
    bridge = makeBridge({ channelFactory: async () => handle.channel });

    await bridge.preheat();

    expect(handle.agent.initializeCalls).toHaveLength(1);
    expect(handle.agent.initializeCalls[0]!.clientCapabilities!.fs).toEqual({
      readTextFile: true,
      writeTextFile: true,
    });
    expect(
      handle.agent.initializeCalls[0]!.clientCapabilities!._meta?.[
        META_KEYS.videoArtifacts
      ],
    ).toBe(true);
  });

  it('keeps private child files off the host even for unsolicited requests', async () => {
    const hostDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-private-host-'),
    );
    const hostFile = path.join(hostDir, 'secret.txt');
    await fs.writeFile(hostFile, 'host secret');
    try {
      const handle = makeChannel();
      const fileSystem = { readText: vi.fn(), writeText: vi.fn() };
      bridge = makeBridge({
        channelFactory: async () => handle.channel,
        privateTranscript: true,
        delegateReadTextFileToClient: true,
        stageLargeSameHostWrites: true,
        fileSystem,
      });
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const capabilities = handle.agent.initializeCalls[0]!.clientCapabilities!;
      expect(capabilities.fs).toEqual({
        readTextFile: false,
        writeTextFile: false,
      });
      expect(
        capabilities._meta?.[SAME_HOST_STAGING_CAPABILITY_META_KEY],
      ).toBeUndefined();
      expect(capabilities._meta?.[META_KEYS.videoArtifacts]).toBeUndefined();
      const params = { sessionId, path: hostFile };
      const denied = {
        data: { details: 'Host filesystem is unavailable to private children' },
      };
      await expect(
        handle.agentConnection.readTextFile(params),
      ).rejects.toMatchObject(denied);
      await expect(
        handle.agentConnection.writeTextFile({ ...params, content: 'x' }),
      ).rejects.toMatchObject(denied);
      expect(await fs.readFile(hostFile, 'utf8')).toBe('host secret');
      expect(fileSystem.readText).not.toHaveBeenCalled();
      expect(fileSystem.writeText).not.toHaveBeenCalled();
    } finally {
      await fs.rm(hostDir, { recursive: true, force: true });
    }
  });

  it('can keep text reads in a same-host ACP child', async () => {
    const handle = makeChannel();
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      delegateReadTextFileToClient: false,
    });

    await bridge.preheat();

    expect(handle.agent.initializeCalls).toHaveLength(1);
    expect(handle.agent.initializeCalls[0]!.clientCapabilities!.fs).toEqual({
      readTextFile: false,
      writeTextFile: true,
    });
    expect(
      handle.agent.initializeCalls[0]!.clientCapabilities!._meta?.[
        SAME_HOST_STAGING_CAPABILITY_META_KEY
      ],
    ).toBeUndefined();
  });

  it('fails closed when a staged write arrives on a bridge without staging enabled', async () => {
    const handle = makeChannel();
    const writeText = vi.fn().mockResolvedValue(undefined);
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      fileSystem: {
        readText: vi.fn(),
        writeText,
      },
    });
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await expect(
      handle.agentConnection.writeTextFile({
        sessionId: spawned.sessionId,
        path: `${WS_A}/target.txt`,
        content: '',
        _meta: {
          [STAGED_WRITE_META_KEY]: {
            v: 1,
            fileName: `${'a'.repeat(32)}.txt`,
            byteLength: 10,
          },
        },
      }),
    ).rejects.toThrow(/Staged write metadata is not enabled/i);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('advertises same-host staging, resolves staged writeTextFile and LOAD_REPLAY, and cleans up on shutdown', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    let stagingDir = '';
    const largeReplayText = 'r'.repeat(160 * 1024);
    const handle = makeChannel({
      loadSessionImpl: async (params) => {
        if (
          params._meta?.[LOAD_REPLAY_MODE_META_KEY] === LOAD_REPLAY_BULK_MODE &&
          stagingDir
        ) {
          const envelope = {
            v: 1,
            updates: [
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: largeReplayText },
              },
            ],
            hasMore: false,
          };
          const { ref } = await writeStagedPayload(
            stagingDir,
            JSON.stringify(envelope),
            'json',
          );
          return {
            _meta: { [STAGED_LOAD_REPLAY_META_KEY]: ref },
          };
        }
        return {};
      },
    });
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      delegateReadTextFileToClient: false,
      stageLargeSameHostWrites: true,
      fileSystem: {
        readText: vi.fn(),
        writeText,
      },
    });

    await bridge.preheat();
    const cap = parseSameHostStagingCapability(
      handle.agent.initializeCalls[0]!.clientCapabilities!._meta,
    );
    expect(cap).toBeDefined();
    stagingDir = cap!.dir;

    const loaded = await bridge.loadSession({
      sessionId: '11111111-2222-4333-8444-555555555555',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 10,
    });
    expect(
      loaded.compactedReplay?.some((e) =>
        JSON.stringify(e).includes(largeReplayText),
      ),
    ).toBe(true);
    expect(await fs.readdir(stagingDir)).toEqual([]);

    const largeContent = `line1\n${'x'.repeat(200 * 1024)}`;
    const { ref, filePath } = await writeStagedPayload(
      stagingDir,
      largeContent,
      'txt',
    );
    await handle.agentConnection.writeTextFile({
      sessionId: loaded.sessionId,
      path: `${WS_A}/big.txt`,
      content: '',
      _meta: {
        encoding: 'utf8',
        [STAGED_WRITE_META_KEY]: ref,
      },
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: loaded.sessionId,
        path: `${WS_A}/big.txt`,
        content: largeContent,
        _meta: { encoding: 'utf8' },
      }),
    );
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Rejects mixed inline + staged content.
    const mixed = await writeStagedPayload(stagingDir, 'abc', 'txt');
    await expect(
      handle.agentConnection.writeTextFile({
        sessionId: loaded.sessionId,
        path: `${WS_A}/mixed.txt`,
        content: 'non-empty',
        _meta: { [STAGED_WRITE_META_KEY]: mixed.ref },
      }),
    ).rejects.toThrow(/empty inline content/i);
    await fs.rm(mixed.filePath, { force: true });

    await bridge.shutdown();
    bridge = undefined;
    await expect(fs.stat(stagingDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses flushOnly + local transcript reader on warm attach and merges local workflow history on tasks polls', async () => {
    const extCalls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const handle = makeChannel({
      extMethodImpl: (method, params) => {
        extCalls.push({ method, params });
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          // Simulate an older child that ignores `flushOnly` and still returns
          // a real record; the bridge must discard it and use readLocalTranscriptPage.
          return {
            v: 1,
            sessionId: params['sessionId'],
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'STALE_OLD_CHILD_RECORD' },
                },
              },
            ],
            hasMore: false,
          };
        }
        if (method === SERVE_STATUS_EXT_METHODS.sessionTasks) {
          return {
            v: 1,
            sessionId: params['sessionId'],
            now: 2000,
            workflowHistoryAnchor: 'workspace',
            deletedWorkflowRunIds: ['wf-deleted-on-child'],
            tasks: [
              {
                id: 'wf-live',
                kind: 'workflow',
                label: 'live',
                status: 'running',
                startTime: 500,
                runtimeMs: 10,
                description: 'live run',
                workflowName: 'live',
                isBackgrounded: false,
                currentPhase: null,
                phaseVisits: [],
                dispatches: [],
                agentsDispatched: 0,
                agentsCompleted: 0,
                tokensSpent: 0,
                tokenBudgetTotal: null,
                recentLogs: [],
                pendingApprovalCount: 0,
              },
            ],
          };
        }
        return {};
      },
    });

    const readLocalTranscriptPage = vi.fn().mockResolvedValue({
      v: 1,
      sessionId: '22222222-3333-4444-8555-666666666666',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'from local reader' },
          },
        },
      ],
      hasMore: false,
    });
    const historicalWorkflow: ServeSessionWorkflowTaskStatus = {
      id: 'wf-hist-1',
      kind: 'workflow',
      label: 'hist',
      status: 'completed',
      startTime: 100,
      runtimeMs: 10,
      description: 'historical run',
      workflowName: 'hist',
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
      isHistorical: true,
    };
    const readLocalWorkflowHistory = vi
      .fn()
      .mockResolvedValue([
        historicalWorkflow,
        { ...historicalWorkflow, id: 'wf-deleted-on-child', startTime: 150 },
      ]);

    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalTranscriptPage,
      readLocalWorkflowHistory,
    });

    const cold = await bridge.loadSession({
      sessionId: '22222222-3333-4444-8555-666666666666',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 10,
    });
    expect(cold.attached).toBe(false);

    // Warm attach should flush via flushOnly: true and read transcript locally.
    extCalls.length = 0;
    const warm = await bridge.loadSession({
      sessionId: cold.sessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 10,
    });
    expect(warm.attached).toBe(true);
    expect(readLocalTranscriptPage).toHaveBeenCalled();
    const transcriptRpcCalls = extCalls.filter(
      (c) => c.method === SERVE_STATUS_EXT_METHODS.sessionTranscript,
    );
    expect(transcriptRpcCalls.length).toBeGreaterThan(0);
    expect(
      transcriptRpcCalls.every((c) => c.params['flushOnly'] === true),
    ).toBe(true);
    expect(
      warm.compactedReplay?.some((e) =>
        JSON.stringify(e).includes('from local reader'),
      ),
    ).toBe(true);
    expect(
      warm.compactedReplay?.some((e) =>
        JSON.stringify(e).includes('STALE_OLD_CHILD_RECORD'),
      ),
    ).toBe(false);

    // Tasks poll asks child with includeWorkflowHistory: false and merges locally.
    extCalls.length = 0;
    const tasks = await bridge.getSessionTasksStatus!(cold.sessionId, {
      includeWorkflows: true,
    });
    expect(extCalls).toEqual([
      {
        method: SERVE_STATUS_EXT_METHODS.sessionTasks,
        params: {
          sessionId: cold.sessionId,
          includeWorkflows: true,
          includeWorkflowHistory: false,
        },
      },
    ]);
    expect(readLocalWorkflowHistory).toHaveBeenCalledWith({
      workspaceCwd: WS_A,
      effectiveCwd: WS_A,
      anchor: 'workspace',
    });
    expect('workflowHistoryAnchor' in tasks).toBe(false);
    expect('deletedWorkflowRunIds' in tasks).toBe(false);
    expect(tasks.tasks.map((t) => t.id)).toEqual(['wf-hist-1', 'wf-live']);
    expect(
      handle.agent.loadSessionCalls[0]?._meta?.[LOAD_REPLAY_PAGE_SIZE_META_KEY],
    ).toBe(10);
  });

  it('keeps private workflow history requests and results on the child', async () => {
    const sessionId = '22222222-3333-4444-8555-666666666667';
    const extCalls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const liveWorkflow: ServeSessionWorkflowTaskStatus = {
      id: 'wf-live',
      kind: 'workflow',
      label: 'live',
      status: 'running',
      startTime: 500,
      runtimeMs: 10,
      description: 'live run',
      workflowName: 'live',
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    };
    const childHistorical: ServeSessionWorkflowTaskStatus = {
      ...liveWorkflow,
      id: 'wf-child-history',
      status: 'completed',
      startTime: 100,
      isHistorical: true,
    };
    const handle = makeChannel({
      newSessionImpl: () => ({ sessionId }),
      extMethodImpl: (method, params) => {
        extCalls.push({ method, params });
        if (method === SERVE_STATUS_EXT_METHODS.sessionTasks) {
          return {
            v: 1,
            sessionId,
            now: 2000,
            workflowHistoryAnchor: 'workspace',
            deletedWorkflowRunIds: ['wf-child-history'],
            tasks: [childHistorical, liveWorkflow],
          };
        }
        return {};
      },
    });
    const readLocalWorkflowHistory = vi
      .fn()
      .mockResolvedValue([{ ...childHistorical, id: 'wf-host-history' }]);
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      privateTranscript: true,
      readLocalWorkflowHistory,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const tasks = await bridge.getSessionTasksStatus!(session.sessionId, {
      includeWorkflows: true,
    });
    expect(readLocalWorkflowHistory).not.toHaveBeenCalled();
    expect(extCalls).toEqual([
      {
        method: SERVE_STATUS_EXT_METHODS.sessionTasks,
        params: { sessionId, includeWorkflows: true },
      },
    ]);
    expect(tasks.tasks.map((task) => task.id)).toEqual([
      'wf-child-history',
      'wf-live',
    ]);
    expect('workflowHistoryAnchor' in tasks).toBe(false);
    expect('deletedWorkflowRunIds' in tasks).toBe(false);
  });

  it('samples the session entry after the in-flight tasks round trip', async () => {
    const seen: Array<{ workspaceCwd: string; effectiveCwd: string }> = [];
    let liveSessionId = '';
    const readLocalWorkflowHistory = vi.fn(
      async (p: { workspaceCwd: string; effectiveCwd: string }) => {
        seen.push({
          workspaceCwd: p.workspaceCwd,
          effectiveCwd: p.effectiveCwd,
        });
        return [];
      },
    );
    const handle = makeChannel({
      extMethodImpl: async (method: string) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTasks) {
          // Relocate strictly inside the in-flight tasks handler. A pre-RPC
          // snapshot of the entry's *field values* would miss this move.
          await bridge!.changeSessionCwd!(liveSessionId, { path: WS_B });
          return {
            v: 1,
            sessionId: liveSessionId,
            now: 1,
            tasks: [],
            workflowHistoryAnchor: 'effective',
          };
        }
        return { previousCwd: WS_A, newCwd: WS_B, warnings: [] };
      },
    });
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalWorkflowHistory,
    });
    const live = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    liveSessionId = live.sessionId;

    await bridge.getSessionTasksStatus!(liveSessionId, {
      includeWorkflows: true,
    });
    expect(seen).toEqual([{ workspaceCwd: WS_A, effectiveCwd: WS_B }]);
  });

  it('keeps the request workspace across a same-id session replacement', async () => {
    const seen: Array<{
      workspaceCwd: string;
      effectiveCwd: string;
      anchor: 'workspace' | 'effective';
    }> = [];
    let liveSessionId = '';
    const sessionIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ] as const;
    let created = 0;
    const handle = makeChannel({
      newSessionImpl: () => ({ sessionId: sessionIds[created++]! }),
      extMethodImpl: async (method: string) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTasks) {
          await bridge!.closeSession!(liveSessionId);
          await bridge!.loadSession!({
            sessionId: liveSessionId,
            workspaceCwd: WS_A,
          });
          await bridge!.changeSessionCwd!(liveSessionId, { path: WS_B });
          return {
            v: 1,
            sessionId: liveSessionId,
            now: 1,
            tasks: [],
            workflowHistoryAnchor: 'effective',
          };
        }
        return { previousCwd: WS_A, newCwd: WS_B, warnings: [] };
      },
    });
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalWorkflowHistory: async (p: {
        workspaceCwd: string;
        effectiveCwd: string;
        anchor: 'workspace' | 'effective';
      }) => {
        seen.push(p);
        return [];
      },
    });
    const live = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sibling = await bridge.spawnOrAttach({
      sessionId: sessionIds[1],
      workspaceCwd: WS_A,
    });
    expect(sibling.sessionId).not.toBe(live.sessionId);
    liveSessionId = live.sessionId;

    await bridge.getSessionTasksStatus!(liveSessionId, {
      includeWorkflows: true,
    });
    expect(seen).toEqual([
      { workspaceCwd: WS_A, effectiveCwd: WS_A, anchor: 'effective' },
    ]);
  });

  it('rejects an unregistered session before workflow history lookup', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const handle = makeChannel({ extMethodImpl: vi.fn() });
    const readLocalWorkflowHistory = vi.fn().mockResolvedValue([]);
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalWorkflowHistory,
    });

    await expect(
      bridge.getSessionTasksStatus!(sessionId, { includeWorkflows: true }),
    ).rejects.toThrow(sessionId);
    expect(handle.agent.extMethodCalls).toHaveLength(0);
    expect(readLocalWorkflowHistory).not.toHaveBeenCalled();
  });

  it('keeps the relocated cwd when tasks outlives an in-flight close', async () => {
    const seen: Array<{
      workspaceCwd: string;
      effectiveCwd: string;
      anchor: 'workspace' | 'effective';
    }> = [];
    let liveSessionId = '';
    const sessionIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ] as const;
    let created = 0;
    const handle = makeChannel({
      newSessionImpl: () => ({ sessionId: sessionIds[created++]! }),
      extMethodImpl: async (method: string) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTasks) {
          await bridge!.changeSessionCwd!(liveSessionId, { path: WS_B });
          await bridge!.closeSession!(liveSessionId);
          return {
            v: 1,
            sessionId: liveSessionId,
            now: 1,
            tasks: [],
            workflowHistoryAnchor: 'effective',
          };
        }
        return { previousCwd: WS_A, newCwd: WS_B, warnings: [] };
      },
    });
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalWorkflowHistory: async (p: {
        workspaceCwd: string;
        effectiveCwd: string;
        anchor: 'workspace' | 'effective';
      }) => {
        seen.push(p);
        return [];
      },
    });
    const live = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sibling = await bridge.spawnOrAttach({
      sessionId: sessionIds[1],
      workspaceCwd: WS_A,
    });
    expect(sibling.sessionId).not.toBe(live.sessionId);
    liveSessionId = live.sessionId;

    await bridge.getSessionTasksStatus!(liveSessionId, {
      includeWorkflows: true,
    });
    expect(seen).toEqual([
      { workspaceCwd: WS_A, effectiveCwd: WS_B, anchor: 'effective' },
    ]);
  });

  it('bounds the daemon-local transcript read and reports an unavailable snapshot on expiry', async () => {
    const handle = makeChannel();
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalTranscriptPage: () => new Promise(() => {}),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    vi.useFakeTimers();
    try {
      let captured: unknown;
      const pending = bridge
        .getSessionTranscriptPage({ sessionId: session.sessionId })
        .catch((error: unknown) => {
          captured = error;
        });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
      expect(captured).toMatchObject({
        code: -32010,
        data: { errorKind: 'transcript_snapshot_unavailable' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps a wedged flushOnly barrier to an unavailable snapshot, not an internal error', async () => {
    const handle = makeChannel({
      extMethodImpl: (method: string) =>
        method === SERVE_STATUS_EXT_METHODS.sessionTranscript
          ? new Promise(() => {})
          : {},
    });
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      readLocalTranscriptPage: async (req) => ({
        v: 1,
        sessionId: req.sessionId,
        events: [],
        hasMore: false,
      }),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    vi.useFakeTimers();
    try {
      let captured: unknown;
      const pending = bridge
        .getSessionTranscriptPage({ sessionId: session.sessionId })
        .catch((error: unknown) => {
          captured = error;
        });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
      expect(captured).toMatchObject({
        code: -32010,
        data: { errorKind: 'transcript_snapshot_unavailable' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlinks the staged envelope when the restore execution-engine receipt mismatches', async () => {
    const stagedRefHolder: { ref?: unknown } = {};
    const handle = makeChannel({
      newSessionImpl: () => ({
        sessionId: '44444444-5555-4666-8777-888888888888',
        _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
      }),
      loadSessionImpl: () => ({
        _meta: {
          [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
          ...(stagedRefHolder.ref !== undefined
            ? { [STAGED_LOAD_REPLAY_META_KEY]: stagedRefHolder.ref }
            : {}),
        },
      }),
    });
    bridge = makeBridge({
      channelFactory: undefined,
      delegateReadTextFileToClient: false,
      stageLargeSameHostWrites: true,
      executionEngines: {
        legacy: async () => handle.channel,
        managed: async () => handle.channel,
        select: () => 'managed',
      },
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const cap = parseSameHostStagingCapability(
      handle.agent.initializeCalls[0]!.clientCapabilities!._meta,
    );
    expect(cap).toBeDefined();
    const stagingDir = cap!.dir;
    const staged = await writeStagedPayload(
      stagingDir,
      JSON.stringify({ v: 1, updates: [], hasMore: false }),
      'json',
    );
    stagedRefHolder.ref = staged.ref;

    await expect(
      bridge.loadSession({
        sessionId: '55555555-6666-4777-8888-999999999999',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        historyPageSize: 10,
      }),
    ).rejects.toThrow(/receipt does not match/);
    expect(await fs.readdir(stagingDir)).toEqual([]);
  });

  it('unlinks staged LOAD_REPLAY files when a timed-out loadSession resolves late', async () => {
    let stagingDir = '';
    let resolveDelayedLoad!: (value: Record<string, unknown>) => void;
    const delayedLoad = new Promise<Record<string, unknown>>((resolve) => {
      resolveDelayedLoad = resolve;
    });
    const timeoutHandle = makeChannel({
      loadSessionImpl: async () => delayedLoad,
    });
    bridge = makeBridge({
      channelFactory: async () => timeoutHandle.channel,
      delegateReadTextFileToClient: false,
      stageLargeSameHostWrites: true,
      sessionRestoreTimeoutMs: 60,
    });
    // Keep one live sibling session on the channel so the timed-out loadSession
    // takes the shared-channel abandoned-restore branch (`fence_shared`) instead
    // of killing an empty channel before the late response arrives.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const cap = parseSameHostStagingCapability(
      timeoutHandle.agent.initializeCalls[0]!.clientCapabilities!._meta,
    );
    expect(cap).toBeDefined();
    stagingDir = cap!.dir;

    await expect(
      bridge.loadSession({
        sessionId: '33333333-4444-4555-8666-777777777777',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        historyPageSize: 10,
      }),
    ).rejects.toThrow(/timed out/i);

    const staged = await writeStagedPayload(
      stagingDir,
      JSON.stringify({ v: 1, updates: [], hasMore: false }),
      'json',
    );
    resolveDelayedLoad({
      _meta: { [STAGED_LOAD_REPLAY_META_KEY]: staged.ref },
    });

    await vi.waitFor(async () => {
      expect(await fs.readdir(stagingDir)).toEqual([]);
    });
  });
});
