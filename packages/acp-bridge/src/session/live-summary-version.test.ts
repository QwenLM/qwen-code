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
} from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import {
  CountTrackedMap,
  NotifyingMap,
  NotifyingSet,
  trackObjectProperties,
} from './live-summary-tracking.js';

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

describe('live-summary-tracking primitives', () => {
  it('CountTrackedMap notifies only on size changes', () => {
    let changes = 0;
    const map = new CountTrackedMap<string, number>(() => {
      changes += 1;
    });
    map.set('a', 1);
    expect(changes).toBe(1);
    map.set('a', 2);
    expect(changes).toBe(1);
    expect(map.delete('missing')).toBe(false);
    expect(changes).toBe(1);
    expect(map.delete('a')).toBe(true);
    expect(changes).toBe(2);
    map.clear();
    expect(changes).toBe(2);
    map.set('b', 1);
    expect(changes).toBe(3);
    map.clear();
    expect(changes).toBe(4);
  });

  it('NotifyingMap notifies on membership or value changes', () => {
    let changes = 0;
    const map = new NotifyingMap<string, object>(() => {
      changes += 1;
    });
    const first = { id: 1 };
    const second = { id: 2 };
    map.set('a', first);
    expect(changes).toBe(1);
    map.set('a', first);
    expect(changes).toBe(1);
    map.set('a', second);
    expect(changes).toBe(2);
    expect(map.delete('a')).toBe(true);
    expect(changes).toBe(3);
    map.clear();
    expect(changes).toBe(3);
  });

  it('NotifyingSet notifies only on actual additions, deletions, and non-empty clears', () => {
    let changes = 0;
    const set = new NotifyingSet<string>(() => {
      changes += 1;
    });
    set.add('s1');
    expect(changes).toBe(1);
    set.add('s1');
    expect(changes).toBe(1);
    expect(set.delete('absent')).toBe(false);
    expect(changes).toBe(1);
    expect(set.delete('s1')).toBe(true);
    expect(changes).toBe(2);
    set.clear();
    expect(changes).toBe(2);
    set.add('s2');
    set.clear();
    expect(changes).toBe(4);
  });

  it('trackObjectProperties notifies only on tracked property mutations and deletes', () => {
    let changes = 0;
    const tracked = new Set<PropertyKey>(['displayName', 'promptActive']);
    const obj = trackObjectProperties<{
      displayName?: string;
      promptActive: boolean;
      lastSeenAt: number;
    }>({ promptActive: false, lastSeenAt: 0 }, tracked, () => {
      changes += 1;
    });

    obj.lastSeenAt = 123;
    expect(changes).toBe(0);
    obj.promptActive = false;
    expect(changes).toBe(0);
    obj.promptActive = true;
    expect(changes).toBe(1);
    obj.displayName = 'Title A';
    expect(changes).toBe(2);
    obj.displayName = 'Title A';
    expect(changes).toBe(2);
    delete obj.displayName;
    expect(changes).toBe(3);
    delete obj.displayName;
    expect(changes).toBe(3);
  });
});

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

    const v0 = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    const spawned = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    const vSpawn = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vSpawn).toBeGreaterThan(v0);

    // Non-summary heartbeat does NOT bump liveSummaryRevision.
    bridge.recordHeartbeat(spawned.sessionId, { clientId: spawned.clientId });
    expect(bridge.getLiveSessionSummaryVersion!(WS_A).revision).toBe(vSpawn);

    // Second distinct client increments clientCount -> bumps revision.
    const secondClient = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expect(secondClient.sessionId).toBe(spawned.sessionId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    const vAttach2 = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vAttach2).toBeGreaterThan(vSpawn);

    // Re-attaching with the same clientId does NOT change clientCount.
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      clientId: secondClient.clientId,
      sessionScope: 'single',
    });
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    expect(bridge.getLiveSessionSummaryVersion!(WS_A).revision).toBe(vAttach2);

    // Detaching one ref of secondClient keeps clientCount === 2, second detach drops to 1.
    await bridge.detachClient(spawned.sessionId, secondClient.clientId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(2);
    expect(bridge.getLiveSessionSummaryVersion!(WS_A).revision).toBe(vAttach2);
    await bridge.detachClient(spawned.sessionId, secondClient.clientId);
    expect(bridge.getSessionSummary(spawned.sessionId).clientCount).toBe(1);
    const vDetach2 = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vDetach2).toBeGreaterThan(vAttach2);

    // displayName update
    await bridge.updateSessionMetadata(spawned.sessionId, {
      displayName: 'Alpha',
    });
    const vName = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vName).toBeGreaterThan(vDetach2);

    // worktree + dependsOnSessionIds + clear
    bridge.setSessionWorktree(spawned.sessionId, {
      slug: 'wt-alpha',
      path: path.join(WS_A, '.wt-alpha'),
      branch: 'feat/alpha',
      dependsOnSessionIds: ['parent-1'],
    });
    const vWtSet = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vWtSet).toBeGreaterThan(vName);

    bridge.setSessionBaseCommit!(spawned.sessionId, 'deadbeef');
    const vBase = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vBase).toBeGreaterThan(vWtSet);

    bridge.clearSessionWorktree!(spawned.sessionId);
    const vWtClear = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vWtClear).toBeGreaterThan(vBase);

    // reconcileSessionPrs intentionally does NOT advance catalogVersion,
    // but MUST advance liveSummaryRevision!
    const catBeforePr = bridge.getSessionCatalogVersion().revision;
    bridge.reconcileSessionPrs!(spawned.sessionId, [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        source: 'create',
        state: 'open',
      },
    ]);
    const vPrReconcile = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vPrReconcile).toBeGreaterThan(vWtClear);
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBeforePr);

    // setSessionPrs + unbind
    bridge.setSessionPrs!(spawned.sessionId, [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        source: 'review',
        state: 'merged',
      },
    ]);
    const vPrSet = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vPrSet).toBeGreaterThan(vPrReconcile);

    // Child-side automatic title notification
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
    const vAutoTitle = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vAutoTitle).toBeGreaterThan(vPrSet);

    // Session removal via closeSession
    await bridge.closeSession(spawned.sessionId);
    const vClosed = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vClosed).toBeGreaterThan(vAutoTitle);
  });

  it('advances on volatile prompt, turnError, retryStatus, and pendingInteractions transitions without breaking catalogVersion', async () => {
    let promptGate = deferred<{ stopReason: 'end_turn' }>();
    let failNextPrompt = false;
    const { bridge, getHandle } = trackBridge({
      promptImpl: async () => {
        if (failNextPrompt) {
          throw new Error('simulated model failure');
        }
        return promptGate.promise;
      },
    });

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const catBaseline = bridge.getSessionCatalogVersion().revision;
    const vIdle = bridge.getLiveSessionSummaryVersion!(WS_A).revision;

    // 1. Prompt becomes active -> hasActivePrompt/pendingPromptCount change
    const prompt1Promise = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await waitForCondition(
      () => bridge.getSessionSummary(session.sessionId).hasActivePrompt,
    );
    const vRunning = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vRunning).toBeGreaterThan(vIdle);
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBaseline);

    // 2. Pending interaction (permission request) added and resolved
    const permPromise = getHandle().agentConnection.requestPermission({
      sessionId: session.sessionId,
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Run shell',
        kind: 'execute',
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).pendingInteractionCount ===
        1,
    );
    const vWaiting = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vWaiting).toBeGreaterThan(vRunning);
    const reqId = bridge.getSessionSummary(session.sessionId)
      .pendingInteractions![0]!.requestId;
    bridge.respondToPermission(reqId, {
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    await permPromise;
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).pendingInteractionCount ===
        0,
    );
    const vResolved = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vResolved).toBeGreaterThan(vWaiting);

    // 3. Retry status notification set and cleared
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
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).retryStatus !== undefined,
    );
    const vRetry = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vRetry).toBeGreaterThan(vResolved);

    await getHandle().agentConnection.extNotification(
      RETRY_STATUS_NOTIFICATION_METHOD,
      {
        v: 1,
        sessionId: session.sessionId,
        active: false,
      },
    );
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).retryStatus === undefined,
    );
    const vRetryCleared = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vRetryCleared).toBeGreaterThan(vRetry);

    // 4. Prompt completes -> hasActivePrompt false, updatedAt set
    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt1Promise;
    await waitForCondition(
      () => !bridge.getSessionSummary(session.sessionId).hasActivePrompt,
    );
    const vDone = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vDone).toBeGreaterThan(vRetryCleared);
    expect(bridge.getSessionSummary(session.sessionId).updatedAt).toBeDefined();

    // 5. Failed prompt sets turnError, subsequent prompt clears turnError
    failNextPrompt = true;
    await bridge
      .sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'fail' }],
      })
      .catch(() => undefined);
    await waitForCondition(
      () => bridge.getSessionSummary(session.sessionId).hasTurnError === true,
    );
    const vErr = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vErr).toBeGreaterThan(vDone);

    failNextPrompt = false;
    promptGate = deferred<{ stopReason: 'end_turn' }>();
    const prompt3Promise = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'recover' }],
    });
    await waitForCondition(
      () => bridge.getSessionSummary(session.sessionId).hasTurnError === false,
    );
    const vRecovered = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vRecovered).toBeGreaterThan(vErr);
    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt3Promise;
    await waitForCondition(
      () => !bridge.getSessionSummary(session.sessionId).hasActivePrompt,
    );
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
    const vBeforeSnap = bridge.getLiveSessionSummaryVersion!(WS_A).revision;

    // Fresh snapshot with a hold -> activeWorkState: 'active' + hasRunningBackgroundTasks: true
    await getHandle().agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 1,
        sessions: [
          {
            sessionId: session.sessionId,
            holds: [{ id: 'bg-1', category: 'shell' }],
            hasRunningBackgroundTasks: true,
          },
        ],
      },
    );
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).activeWorkState ===
        'active',
    );
    expect(
      bridge.getSessionSummary(session.sessionId).hasRunningBackgroundTasks,
    ).toBe(true);
    const vHeld = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vHeld).toBeGreaterThan(vBeforeSnap);

    // Fresh snapshot releasing the hold -> activeWorkState: 'idle'
    await getHandle().agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 2,
        sessions: [
          {
            sessionId: session.sessionId,
            holds: [],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await waitForCondition(
      () =>
        bridge.getSessionSummary(session.sessionId).activeWorkState === 'idle',
    );
    const vIdle = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vIdle).toBeGreaterThan(vHeld);

    // Advance right up to the exact inclusive boundary: still fresh, revision unchanged.
    vi.setSystemTime(baseTime + staleWindowMs);
    expect(bridge.getLiveSessionSummaryVersion!(WS_A).revision).toBe(vIdle);
    expect(bridge.getSessionSummary(session.sessionId).activeWorkState).toBe(
      'idle',
    );

    // 1ms past the boundary without ANY mutation: activeWorkState flips to 'unknown'
    // and liveSummaryRevision MUST advance.
    vi.setSystemTime(baseTime + staleWindowMs + 1);
    const vStale = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vStale).toBeGreaterThan(vIdle);
    expect(bridge.getSessionSummary(session.sessionId).activeWorkState).toBe(
      'unknown',
    );

    // Subsequent reads while still stale stay cached at vStale.
    vi.setSystemTime(baseTime + staleWindowMs + 5_000);
    expect(bridge.getLiveSessionSummaryVersion!(WS_A).revision).toBe(vStale);

    // Backward NTP jump back inside freshness window invalidates again.
    vi.setSystemTime(baseTime + staleWindowMs - 10);
    const vRegressed = bridge.getLiveSessionSummaryVersion!(WS_A).revision;
    expect(vRegressed).toBeGreaterThan(vStale);
    expect(bridge.getSessionSummary(session.sessionId).activeWorkState).toBe(
      'idle',
    );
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
    const runtimeDir = path.join(tmp, 'runtime');
    const filePath = path.join(wsDir, 'report.md');
    await fs.writeFile(filePath, '# Hello\n', 'utf8');

    const { bridge, getHandle } = trackBridge({}, wsDir, {
      artifactSnapshotRuntimeBaseDir: runtimeDir,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: wsDir });
    const v0 = bridge.getLiveSessionSummaryVersion!(wsDir).revision;

    // Auto-recorded workspace artifact from child tool update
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
    await waitForCondition(
      () => bridge.getSessionSummary(session.sessionId).artifactCount === 1,
    );
    const v1 = bridge.getLiveSessionSummaryVersion!(wsDir).revision;
    expect(v1).toBeGreaterThan(v0);

    // Deleting the auto-recorded workspace file causes getSessionArtifacts (list)
    // after the workspace stat refresh TTL to forget the vanished artifact and
    // drop artifactCount back to 0.
    await fs.unlink(filePath);
    vi.setSystemTime(baseTime + 10_000);
    await bridge.getSessionArtifacts(session.sessionId, {
      clientId: session.clientId,
    });
    expect(
      bridge.getSessionSummary(session.sessionId).artifactCount,
    ).toBeUndefined();
    const v2 = bridge.getLiveSessionSummaryVersion!(wsDir).revision;
    expect(v2).toBeGreaterThan(v1);

    // Explicit client link artifact + removeSessionArtifact
    const addedLink = await bridge.addSessionArtifact(
      session.sessionId,
      {
        url: 'https://example.com/artifact',
        title: 'Example',
        kind: 'link',
      },
      { clientId: session.clientId },
    );
    const artifactId = addedLink.changes[0]!.artifactId;
    const v3 = bridge.getLiveSessionSummaryVersion!(wsDir).revision;
    expect(v3).toBeGreaterThan(v2);

    await bridge.removeSessionArtifact(session.sessionId, artifactId, {
      clientId: session.clientId,
    });
    const v4 = bridge.getLiveSessionSummaryVersion!(wsDir).revision;
    expect(v4).toBeGreaterThan(v3);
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
});
