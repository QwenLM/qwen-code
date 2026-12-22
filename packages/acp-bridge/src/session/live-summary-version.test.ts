/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PROTOCOL_VERSION,
  type InitializeResponse,
  type LoadSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { createAcpSessionBridge } from '../bridge.js';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  ACTIVE_WORK_STALE_INTERVALS,
  type AcpSessionBridge,
} from '../bridgeTypes.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type ChannelHandle,
  type FakeAgentOpts,
} from '../internal/testUtils.js';
import { RETRY_STATUS_NOTIFICATION_METHOD } from '../utils/retry-status.js';
import { SessionArtifactStore } from './sessionArtifacts.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeActiveWorkInit(
  intervalMs = ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    },
  };
}

describe('AcpSessionBridge.getLiveSessionSummaryVersion', () => {
  const bridges: AcpSessionBridge[] = [];
  const tempDirs: string[] = [];

  function trackBridge(
    agentOpts: FakeAgentOpts = {},
    boundWorkspace = WS_A,
    extra: Parameters<typeof createAcpSessionBridge>[0] extends infer O
      ? Partial<O>
      : never = {},
  ): { bridge: AcpSessionBridge; getHandle: () => ChannelHandle } {
    let handle!: ChannelHandle;
    const bridge = makeBridge({
      boundWorkspace,
      channelFactory: async () => {
        handle = makeChannel(agentOpts);
        return handle.channel;
      },
      ...extra,
    });
    bridges.push(bridge);
    return { bridge, getHandle: () => handle };
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (bridges.length > 0) {
      await bridges
        .pop()!
        .shutdown()
        .catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs
        .rm(tempDirs.pop()!, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  it('returns stable generation/revision while idle, distinguishes bridges, and flags mismatched/retargeted workspaces', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'live-ver-ws-'));
    tempDirs.push(tmp);
    const wsA = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'a'), { recursive: true })
        .then(() => path.join(tmp, 'a')),
    );
    const wsB = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'b'), { recursive: true })
        .then(() => path.join(tmp, 'b')),
    );
    const linkPath = path.join(tmp, 'link');
    await fs.symlink(wsA, linkPath);

    const { bridge: bridgeA } = trackBridge({}, wsA);
    const { bridge: bridgeB } = trackBridge({}, wsA);

    const vA0 = bridgeA.getLiveSessionSummaryVersion!(wsA);
    const vB0 = bridgeB.getLiveSessionSummaryVersion!(wsA);
    expect(vA0.generation).not.toBe(vB0.generation);
    expect(vA0.workspaceMatched).toBe(true);
    expect(bridgeA.getLiveSessionSummaryVersion!(wsA)).toEqual(vA0);

    expect(bridgeA.getLiveSessionSummaryVersion!(wsB)).toEqual({
      generation: vA0.generation,
      revision: 0,
      workspaceMatched: false,
    });
    expect(bridgeA.getLiveSessionSummaryVersion!('relative/path')).toEqual({
      generation: vA0.generation,
      revision: 0,
      workspaceMatched: false,
    });

    await bridgeA.spawnOrAttach({ workspaceCwd: wsA });
    const vLinkA = bridgeA.getLiveSessionSummaryVersion!(linkPath);
    expect(vLinkA.workspaceMatched).toBe(true);
    expect(vLinkA.revision).toBeGreaterThan(vA0.revision);

    // Retargeting the symlink away from boundWorkspace must immediately flip
    // workspaceMatched without needing any in-bridge mutation.
    await fs.unlink(linkPath);
    await fs.symlink(wsB, linkPath);
    const vLinkB = bridgeA.getLiveSessionSummaryVersion!(linkPath);
    expect(vLinkB.workspaceMatched).toBe(false);
    expect(bridgeA.listWorkspaceSessions(linkPath)).toEqual([]);

    await fs.unlink(linkPath);
    await fs.symlink(wsA, linkPath);
    const vLinkBack = bridgeA.getLiveSessionSummaryVersion!(linkPath);
    expect(vLinkBack.workspaceMatched).toBe(true);
    expect(vLinkBack.revision).toBe(vLinkA.revision);
  });

  it('advances on session lifecycle, metadata, worktree, baseCommit, PR reconcile, and client count changes', async () => {
    let seq = 0;
    const { bridge, getHandle } = trackBridge({
      newSessionImpl: async () => ({ sessionId: `sess-${++seq}` }),
    });
    const rev = () => bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    let prev = rev();
    const expectAdvanced = () => {
      const next = rev();
      expect(next).toBeGreaterThan(prev);
      prev = next;
    };

    const spawned = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expectAdvanced();

    // Non-summary heartbeat does NOT bump liveSummaryRevision.
    bridge.recordHeartbeat(spawned.sessionId, { clientId: spawned.clientId });
    expect(rev()).toBe(prev);

    // Second distinct client increments clientCount -> bumps revision.
    const secondClient = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expect(secondClient.sessionId).toBe(spawned.sessionId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    expectAdvanced();

    // Re-attaching with the same clientId does NOT change clientCount.
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      clientId: secondClient.clientId,
      sessionScope: 'single',
    });
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    expect(rev()).toBe(prev);

    // Detaching one ref keeps clientCount === 2; second detach drops to 1.
    await bridge.detachClient(spawned.sessionId, secondClient.clientId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    expect(rev()).toBe(prev);
    await bridge.detachClient(spawned.sessionId, secondClient.clientId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(1);
    expectAdvanced();

    await bridge.updateSessionMetadata(spawned.sessionId, {
      displayName: 'Alpha',
    });
    expectAdvanced();

    bridge.setSessionWorktree(spawned.sessionId, {
      slug: 'wt-alpha',
      path: path.join(WS_A, '.wt-alpha'),
      branch: 'feat/alpha',
      dependsOnSessionIds: ['parent-1'],
    });
    expectAdvanced();

    bridge.setSessionBaseCommit!(spawned.sessionId, 'deadbeef');
    expectAdvanced();

    bridge.clearSessionWorktree!(spawned.sessionId);
    expectAdvanced();

    // reconcileSessionPrs must NOT advance catalogVersion, but MUST advance liveSummaryRevision.
    const catBeforePr = bridge.getSessionCatalogVersion().revision;
    bridge.reconcileSessionPrs!(spawned.sessionId, [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        source: 'create',
        state: 'open',
      },
    ]);
    expectAdvanced();
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBeforePr);

    bridge.setSessionPrs!(spawned.sessionId, [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        source: 'review',
        state: 'merged',
      },
    ]);
    expectAdvanced();

    await getHandle().agentConnection.extNotification(
      'qwen/notify/session/title-update',
      {
        sessionId: spawned.sessionId,
        title: 'Auto Rename',
        titleSource: 'manual',
        explicitRename: true,
      },
    );
    await waitForCondition(
      () =>
        bridge.getSessionSummary(spawned.sessionId).displayName ===
        'Auto Rename',
    );
    expectAdvanced();

    await bridge.closeSession(spawned.sessionId);
    expectAdvanced();
  });

  it('advances on volatile prompt, turnError, retryStatus, and pendingInteractions transitions without breaking catalogVersion', async () => {
    let promptGate = deferred<{ stopReason: 'end_turn' }>();
    let failNextPrompt = false;
    const { bridge, getHandle } = trackBridge({
      promptImpl: async () => {
        if (failNextPrompt) throw new Error('simulated model failure');
        return promptGate.promise;
      },
    });

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sum = () => bridge.getSessionSummary(session.sessionId);
    const rev = () => bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    const catBaseline = bridge.getSessionCatalogVersion().revision;
    let prev = rev();
    const expectAdvanced = () => {
      const next = rev();
      expect(next).toBeGreaterThan(prev);
      prev = next;
    };

    const prompt1Promise = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await waitForCondition(() => sum().hasActivePrompt);
    expectAdvanced();
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBaseline);

    const permPromise = getHandle().agentConnection.requestPermission({
      sessionId: session.sessionId,
      toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await waitForCondition(() => sum().pendingInteractionCount === 1);
    expectAdvanced();
    bridge.respondToPermission(sum().pendingInteractions![0]!.requestId, {
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    await permPromise;
    await waitForCondition(() => sum().pendingInteractionCount === 0);
    expectAdvanced();

    await getHandle().agentConnection.extNotification(
      RETRY_STATUS_NOTIFICATION_METHOD,
      {
        v: 1,
        sessionId: session.sessionId,
        active: true,
        attempt: 1,
        maxRetries: 3,
        delayMs: 1_000,
        retryAt: Date.now() + 1_000,
        statusCode: 429,
      },
    );
    await waitForCondition(() => sum().retryStatus !== undefined);
    expectAdvanced();

    await getHandle().agentConnection.extNotification(
      RETRY_STATUS_NOTIFICATION_METHOD,
      { v: 1, sessionId: session.sessionId, active: false },
    );
    await waitForCondition(() => sum().retryStatus === undefined);
    expectAdvanced();

    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt1Promise;
    await waitForCondition(() => !sum().hasActivePrompt);
    expectAdvanced();
    expect(sum().updatedAt).toBeDefined();

    failNextPrompt = true;
    await bridge
      .sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'fail' }],
      })
      .catch(() => undefined);
    await waitForCondition(() => sum().hasTurnError === true);
    expectAdvanced();

    failNextPrompt = false;
    promptGate = deferred<{ stopReason: 'end_turn' }>();
    const prompt3Promise = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'recover' }],
    });
    await waitForCondition(() => sum().hasTurnError === false);
    expectAdvanced();
    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt3Promise;
    await waitForCondition(() => !sum().hasActivePrompt);
  });

  it('advances on activeWork snapshot changes, wall-clock freshness expiry, and backward clock regression', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const intervalMs = ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS;
    const staleWindowMs = intervalMs * ACTIVE_WORK_STALE_INTERVALS;
    const { bridge, getHandle } = trackBridge({
      initializeImpl: () => makeActiveWorkInit(intervalMs),
    });

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sum = () => bridge.getSessionSummary(session.sessionId);
    const rev = () => bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    const sendSnap = (
      seq: number,
      holds: Array<{ id: string; category: string }>,
      hasRunningBackgroundTasks: boolean,
    ) =>
      getHandle().agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq,
          sessions: [
            { sessionId: session.sessionId, holds, hasRunningBackgroundTasks },
          ],
        },
      );

    const vBeforeSnap = rev();
    await sendSnap(1, [{ id: 'bg-1', category: 'shell' }], true);
    await waitForCondition(() => sum().activeWorkState === 'active');
    expect(sum().hasRunningBackgroundTasks).toBe(true);
    const vHeld = rev();
    expect(vHeld).toBeGreaterThan(vBeforeSnap);

    await sendSnap(2, [], false);
    await waitForCondition(() => sum().activeWorkState === 'idle');
    const vIdle = rev();
    expect(vIdle).toBeGreaterThan(vHeld);

    // Exact inclusive boundary: still fresh, revision unchanged.
    vi.setSystemTime(baseTime + staleWindowMs);
    expect(rev()).toBe(vIdle);
    expect(sum().activeWorkState).toBe('idle');

    // 1ms past boundary without any mutation: activeWorkState -> 'unknown', revision advances.
    vi.setSystemTime(baseTime + staleWindowMs + 1);
    const vStale = rev();
    expect(vStale).toBeGreaterThan(vIdle);
    expect(sum().activeWorkState).toBe('unknown');

    // Subsequent reads while still stale stay cached at vStale.
    vi.setSystemTime(baseTime + staleWindowMs + 5_000);
    expect(rev()).toBe(vStale);

    // Backward NTP jump back inside freshness window invalidates again.
    vi.setSystemTime(baseTime + staleWindowMs - 10);
    const vRegressed = rev();
    expect(vRegressed).toBeGreaterThan(vStale);
    expect(sum().activeWorkState).toBe('idle');
  });

  it('advances on artifactCount mutations including upsert, remove, and vanished-file cleanup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'live-ver-art-'));
    tempDirs.push(tmp);
    const wsDir = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'ws'), { recursive: true })
        .then(() => path.join(tmp, 'ws')),
    );
    const filePath = path.join(wsDir, 'report.md');
    await fs.writeFile(filePath, '# Hello\n', 'utf8');

    const { bridge, getHandle } = trackBridge({}, wsDir, {
      artifactSnapshotRuntimeBaseDir: path.join(tmp, 'runtime'),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: wsDir });
    const sum = () => bridge.getSessionSummary(session.sessionId);
    const rev = () => bridge.getLiveSessionSummaryVersion!(wsDir).revision;
    let prev = rev();
    const expectAdvanced = () => {
      const next = rev();
      expect(next).toBeGreaterThan(prev);
      prev = next;
    };

    await getHandle().agentConnection.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-art-1',
        status: 'completed',
        _meta: {
          toolName: 'write_file',
          artifacts: [
            {
              workspacePath: 'report.md',
              kind: 'document',
              title: 'Report',
              toolName: 'write_file',
            },
          ],
        },
      },
    });
    await waitForCondition(() => sum().artifactCount === 1);
    expectAdvanced();

    // Deleting the auto-recorded file causes list() after stat TTL to drop artifactCount to 0.
    await fs.unlink(filePath);
    vi.setSystemTime(baseTime + 10_000);
    await bridge.getSessionArtifacts(session.sessionId, {
      clientId: session.clientId,
    });
    expect(sum().artifactCount).toBeUndefined();
    expectAdvanced();

    const addedLink = await bridge.addSessionArtifact(
      session.sessionId,
      { url: 'https://example.com/artifact', title: 'Example', kind: 'link' },
      { clientId: session.clientId },
    );
    expectAdvanced();

    await bridge.removeSessionArtifact(
      session.sessionId,
      addedLink.changes[0]!.artifactId,
      { clientId: session.clientId },
    );
    expectAdvanced();
  });

  it('advances on channel crash tearing down live sessions', async () => {
    const { bridge, getHandle } = trackBridge();
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const vBeforeCrash = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    getHandle().crash({ exitCode: 137, signalCode: 'SIGKILL' });
    await waitForCondition(
      () => bridge.listWorkspaceSessions(WS_A).length === 0,
    );
    const vAfterCrash = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vAfterCrash).toBeGreaterThan(vBeforeCrash);
  });

  it('advances on user_question interactions, recencyAt, lastUserPromptAt, and backgroundTurn transitions', async () => {
    const { bridge, getHandle } = trackBridge({
      initializeImpl: () => makeActiveWorkInit(),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sum = () => bridge.getSessionSummary(session.sessionId);
    const rev = () => bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    let prev = rev();
    const expectAdvanced = () => {
      const next = rev();
      expect(next).toBeGreaterThan(prev);
      prev = next;
    };

    const questionPromise = getHandle().agentConnection.requestPermission({
      sessionId: session.sessionId,
      toolCall: {
        toolCallId: 'q-1',
        title: 'Choose option',
        _meta: {
          qwenInteractionKind: 'user_question',
          qwenQuestions: [{ header: 'Choice', question: 'Pick one?' }],
        },
      },
      options: [{ optionId: 'a', name: 'Option A', kind: 'allow_once' }],
    });
    await waitForCondition(() => sum().isWaitingForUserQuestion === true);
    expectAdvanced();
    bridge.respondToPermission(sum().pendingInteractions![0]!.requestId, {
      outcome: { outcome: 'selected', optionId: 'a' },
    });
    await questionPromise;
    await waitForCondition(() => sum().isWaitingForUserQuestion === false);
    expectAdvanced();

    const nextRecency = '2099-01-01T10:00:00.000Z';
    await getHandle().agentConnection.extNotification(
      'qwen/notify/session/recency',
      { v: 1, sessionId: session.sessionId, timestamp: nextRecency },
    );
    await waitForCondition(() => sum().recencyAt === nextRecency);
    expectAdvanced();

    const nextLastPrompt = '2099-01-01T10:01:00.000Z';
    await getHandle().agentConnection.extNotification(
      'qwen/notify/session/last-user-prompt',
      { v: 1, sessionId: session.sessionId, timestamp: nextLastPrompt },
    );
    await waitForCondition(() => sum().lastUserPromptAt === nextLastPrompt);
    expectAdvanced();

    const bgTurnId = 'bg-turn-1';
    const bgStartRes = await getHandle().agentConnection.extMethod(
      '_qwencode/start_turn',
      {
        sessionId: session.sessionId,
        source: 'background_notification',
        turnId: bgTurnId,
        taskId: 'bg-task-1',
        kind: 'agent',
        startedAt: Date.now(),
      },
    );
    expect(bgStartRes['accepted']).toBe(true);
    await waitForCondition(() => sum().backgroundTurn?.turnId === bgTurnId);
    expectAdvanced();

    await getHandle().agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 1,
        sessions: [
          {
            sessionId: session.sessionId,
            holds: [],
            finishedBackgroundTurnId: bgTurnId,
          },
        ],
      },
    );
    await waitForCondition(() => sum().backgroundTurn === undefined);
    expectAdvanced();
  });

  it('advances on artifactCountPending entering and leaving during loadSession restore', async () => {
    const sessionId = 'restore-pending-ver';
    const artifactUrl = 'https://example.com/restore-pending';
    const artifactId = stableSessionArtifactId(sessionId, `url:${artifactUrl}`);
    const restoreGate = deferred<void>();
    const originalRestore = SessionArtifactStore.prototype.restore;
    const restoreSpy = vi
      .spyOn(SessionArtifactStore.prototype, 'restore')
      .mockImplementation(async function (this: SessionArtifactStore, ...args) {
        await restoreGate.promise;
        return originalRestore.apply(this, args);
      });
    onTestFinished(() => {
      restoreGate.resolve();
      restoreSpy.mockRestore();
    });

    const { bridge } = trackBridge({
      loadSessionImpl: () =>
        ({
          artifactSnapshot: {
            v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
            sessionId,
            sequence: 1,
            artifacts: [
              {
                id: artifactId,
                kind: 'link',
                storage: 'external_url',
                source: 'client',
                status: 'available',
                title: 'Restored Link',
                url: artifactUrl,
                retention: 'restorable',
                clientRetained: true,
                createdAt: '2026-07-04T00:00:00.000Z',
                updatedAt: '2026-07-04T00:00:00.000Z',
              },
            ],
            warnings: [],
          },
        }) as LoadSessionResponse,
    });

    const v0 = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    const loadPromise = bridge.loadSession({ sessionId, workspaceCwd: WS_A });
    await waitForCondition(() => {
      const row = bridge
        .listWorkspaceSessions(WS_A)
        .find((s) => s.sessionId === sessionId);
      return row?.artifactCountPending === true;
    });
    const vPending = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vPending).toBeGreaterThan(v0);

    restoreGate.resolve();
    await loadPromise;
    const settled = bridge.getSessionSummary(sessionId);
    expect(settled.artifactCountPending).toBeUndefined();
    expect(settled.artifactCount).toBe(1);
    const vSettled = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vSettled).toBeGreaterThan(vPending);
  });

  it('advances when pendingRestoreIds clears even with an empty artifact snapshot', async () => {
    const sessionId = 'restore-pending-empty-ver';
    // Gate the post-registerClient artifact read so the pending marker is
    // sampled with clientCount already settled. An empty snapshot restores no
    // artifact, so `pendingRestoreIds.delete` is the only remaining bump.
    const listGate = deferred<void>();
    const originalListRestored = SessionArtifactStore.prototype.listRestored;
    const listSpy = vi
      .spyOn(SessionArtifactStore.prototype, 'listRestored')
      .mockImplementation(async function (this: SessionArtifactStore) {
        await listGate.promise;
        return originalListRestored.apply(this);
      });
    onTestFinished(() => {
      listGate.resolve();
      listSpy.mockRestore();
    });

    const { bridge } = trackBridge({
      loadSessionImpl: () =>
        ({
          artifactSnapshot: {
            v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
            sessionId,
            sequence: 1,
            artifacts: [],
            warnings: [],
          },
        }) as LoadSessionResponse,
    });

    const loadPromise = bridge.loadSession({ sessionId, workspaceCwd: WS_A });
    await waitForCondition(() => {
      const row = bridge
        .listWorkspaceSessions(WS_A)
        .find((s) => s.sessionId === sessionId);
      return row?.artifactCountPending === true && row.clientCount === 1;
    });
    const vPending = bridge.getLiveSessionSummaryVersion!(WS_A).revision;

    listGate.resolve();
    await loadPromise;
    const settled = bridge.getSessionSummary(sessionId);
    expect(settled.artifactCountPending).toBeUndefined();
    expect(settled.artifactCount).toBeUndefined();
    expect(settled.clientCount).toBe(1);
    const vSettled = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vSettled).toBeGreaterThan(vPending);
  });
});
