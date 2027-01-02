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
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  ACTIVE_WORK_STALE_INTERVALS,
  createAcpSessionBridge,
} from '@qwen-code/acp-bridge';
import {
  collectedAfterGc,
  makeChannel,
  WS_A,
  WS_B,
  type ChannelHandle,
  type FakeAgentOpts,
} from '@qwen-code/acp-bridge/internal/testUtils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeLiveSessionSummaryVersion,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearLiveFingerprintCache,
  computeLiveFingerprint,
  hashLiveSessions,
} from './session-list-live-fingerprint.js';

function summary(
  sessionId: string,
  extra: Record<string, unknown> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/project',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    ...extra,
  };
}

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

describe('computeLiveFingerprint revision-driven caching and invalidation', () => {
  const bridges: AcpSessionBridge[] = [];
  const tempDirs: string[] = [];

  function makeRealBridge(
    workspaceCwd: string,
    agentOpts: FakeAgentOpts = {},
    extra: Partial<Parameters<typeof createAcpSessionBridge>[0]> = {},
  ): { bridge: AcpSessionBridge; getHandle: () => ChannelHandle } {
    let handle!: ChannelHandle;
    const realBridge = createAcpSessionBridge({
      boundWorkspace: workspaceCwd,
      channelFactory: async () => {
        handle = makeChannel(agentOpts);
        return handle.channel;
      },
      ...extra,
    });
    bridges.push(realBridge);
    return { bridge: realBridge, getHandle: () => handle };
  }

  afterEach(async () => {
    clearLiveFingerprintCache();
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

  it('computes live summary projection once across repeated idle reads and matches hashLiveSessions', async () => {
    let seq = 0;
    const { bridge: realBridge } = makeRealBridge(WS_A, {
      newSessionImpl: async () => ({ sessionId: `idle-${++seq}` }),
    });
    const s1 = await realBridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const s2 = await realBridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    await realBridge.updateSessionMetadata(s1.sessionId, {
      displayName: 'First',
    });

    const listSpy = vi.spyOn(realBridge, 'listWorkspaceSessions');
    const pageIds = [s1.sessionId, s2.sessionId];
    const first = computeLiveFingerprint(
      realBridge,
      WS_A,
      true,
      false,
      'active',
      pageIds,
    );
    expect(listSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 10; i++) {
      const next = computeLiveFingerprint(
        realBridge,
        WS_A,
        true,
        false,
        'active',
        pageIds,
      );
      expect(next).toBe(first);
    }
    // Still only 1 projection/hash across all 11 idle reads.
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Exact parity with uncached full hashLiveSessions.
    const full = hashLiveSessions(
      realBridge,
      realBridge.listWorkspaceSessions(WS_A),
      true,
      false,
      'active',
      pageIds,
    );
    expect(first).toBe(full);

    // clearLiveFingerprintCache forces recomputation on next call.
    listSpy.mockClear();
    clearLiveFingerprintCache();
    expect(
      computeLiveFingerprint(realBridge, WS_A, true, false, 'active', pageIds),
    ).toBe(first);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('invalidates immediately across every public summary field category and matches hashLiveSessions', async () => {
    let seq = 0;
    let promptGate = deferred<{ stopReason: 'end_turn' }>();
    let failPrompt = false;
    const { bridge: realBridge, getHandle } = makeRealBridge(WS_A, {
      newSessionImpl: async () => ({ sessionId: `mut-${++seq}` }),
      promptImpl: async () => {
        if (failPrompt) throw new Error('boom');
        return promptGate.promise;
      },
    });
    const s1 = await realBridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });

    const readCached = () =>
      computeLiveFingerprint(realBridge, WS_A, true, false, 'active');
    const readFull = () =>
      hashLiveSessions(
        realBridge,
        realBridge.listWorkspaceSessions(WS_A),
        true,
        false,
        'active',
      );

    let prev = readCached();
    expect(prev).toBe(readFull());

    const expectMutated = (label: string) => {
      const cached = readCached();
      const full = readFull();
      expect(cached, `${label}: parity with hashLiveSessions`).toBe(full);
      expect(cached, `${label}: must invalidate prior fingerprint`).not.toBe(
        prev,
      );
      prev = cached;
    };

    // 1. displayName
    await realBridge.updateSessionMetadata(s1.sessionId, {
      displayName: 'Renamed',
    });
    expectMutated('displayName');

    // 2. worktree & dependsOnSessionIds
    realBridge.setSessionWorktree(s1.sessionId, {
      slug: 'wt-1',
      path: path.join(WS_A, '.wt-1'),
      branch: 'feat/wt-1',
      dependsOnSessionIds: ['dep-1'],
    });
    expectMutated('worktree+dependsOnSessionIds');

    // 3. baseCommit
    realBridge.setSessionBaseCommit!(s1.sessionId, 'abcdef01');
    expectMutated('baseCommit');

    // 4. clear worktree
    realBridge.clearSessionWorktree!(s1.sessionId);
    expectMutated('clearSessionWorktree');

    // 5. prs via reconcileSessionPrs (no catalogVersion bump) and setSessionPrs
    realBridge.reconcileSessionPrs!(s1.sessionId, [
      {
        number: 7,
        url: 'https://github.com/org/repo/pull/7',
        source: 'create',
        state: 'open',
      },
    ]);
    expectMutated('reconcileSessionPrs');

    realBridge.setSessionPrs!(s1.sessionId, [
      {
        number: 7,
        url: 'https://github.com/org/repo/pull/7',
        source: 'review',
        state: 'merged',
      },
    ]);
    expectMutated('setSessionPrs');

    // 6. clientCount attach + detach
    const secondClient = await realBridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expectMutated('clientCount+1');
    await realBridge.detachClient(s1.sessionId, secondClient.clientId);
    expectMutated('clientCount-1');

    // 7. artifactCount add + remove
    const added = await realBridge.addSessionArtifact(
      s1.sessionId,
      { url: 'https://example.com/a', title: 'A', kind: 'link' },
      { clientId: s1.clientId },
    );
    expectMutated('artifactCount+1');
    await realBridge.removeSessionArtifact(
      s1.sessionId,
      added.changes[0]!.artifactId,
      { clientId: s1.clientId },
    );
    expectMutated('artifactCount-1');

    // 8. hasActivePrompt + pendingPromptCount
    const sum = () => realBridge.getSessionSummary(s1.sessionId);
    const prompt1 = realBridge.sendPrompt(s1.sessionId, {
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: 'run' }],
    });
    await waitForCondition(() => sum().hasActivePrompt);
    expectMutated('hasActivePrompt=true');

    // 9. pendingInteractions
    const permPromise = getHandle().agentConnection.requestPermission({
      sessionId: s1.sessionId,
      toolCall: { toolCallId: 'tc-1', title: 'Bash', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await waitForCondition(() => sum().pendingInteractionCount === 1);
    expectMutated('pendingInteractions+1');
    realBridge.respondToPermission(sum().pendingInteractions![0]!.requestId, {
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    await permPromise;
    await waitForCondition(() => sum().pendingInteractionCount === 0);
    expectMutated('pendingInteractions-1');

    // 10. retryStatus set + clear
    await getHandle().agentConnection.extNotification(
      'qwen/notify/session/retry-status',
      {
        v: 1,
        sessionId: s1.sessionId,
        active: true,
        attempt: 2,
        maxRetries: 5,
        delayMs: 2_000,
        retryAt: Date.now() + 2_000,
        statusCode: 503,
      },
    );
    await waitForCondition(() => sum().retryStatus !== undefined);
    expectMutated('retryStatus=active');
    await getHandle().agentConnection.extNotification(
      'qwen/notify/session/retry-status',
      { v: 1, sessionId: s1.sessionId, active: false },
    );
    await waitForCondition(() => sum().retryStatus === undefined);
    expectMutated('retryStatus=cleared');

    // 11. prompt completes -> hasActivePrompt=false + updatedAt
    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt1;
    await waitForCondition(() => !sum().hasActivePrompt);
    expectMutated('promptComplete+updatedAt');

    // 12. turnError set + cleared
    failPrompt = true;
    await realBridge
      .sendPrompt(s1.sessionId, {
        sessionId: s1.sessionId,
        prompt: [{ type: 'text', text: 'err' }],
      })
      .catch(() => undefined);
    await waitForCondition(() => sum().hasTurnError === true);
    expectMutated('turnError=set');

    failPrompt = false;
    promptGate = deferred<{ stopReason: 'end_turn' }>();
    const prompt3 = realBridge.sendPrompt(s1.sessionId, {
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: 'ok' }],
    });
    await waitForCondition(() => sum().hasTurnError === false);
    expectMutated('turnError=cleared');
    promptGate.resolve({ stopReason: 'end_turn' });
    await prompt3;
    await waitForCondition(() => !sum().hasActivePrompt);
    expectMutated('prompt3Complete');

    // 13. Hidden source spawn & close stay consistent with hashLiveSessions
    const hidden = await realBridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      sourceType: 'agent',
      sourceId: 'agent-1',
    });
    expect(readCached()).toBe(readFull());
    expect(readCached()).toBe(prev);
    await realBridge.closeSession(hidden.sessionId);
    expect(readCached()).toBe(readFull());
    expect(readCached()).toBe(prev);

    // 14. Visible session close invalidates
    await realBridge.closeSession(s1.sessionId);
    expectMutated('closeSession');
  });

  it('invalidates cached fingerprint when activeWorkState expires purely by wall-clock time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const intervalMs = ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS;
    const staleWindowMs = intervalMs * ACTIVE_WORK_STALE_INTERVALS;
    const { bridge: realBridge, getHandle } = makeRealBridge(WS_A, {
      initializeImpl: () => makeActiveWorkInit(intervalMs),
    });

    const s1 = await realBridge.spawnOrAttach({ workspaceCwd: WS_A });
    await getHandle().agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 1,
        sessions: [
          {
            sessionId: s1.sessionId,
            holds: [],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await waitForCondition(
      () =>
        realBridge.getSessionSummary(s1.sessionId).activeWorkState === 'idle',
    );

    const listSpy = vi.spyOn(realBridge, 'listWorkspaceSessions');
    const fpIdle = computeLiveFingerprint(
      realBridge,
      WS_A,
      true,
      false,
      'active',
    );
    expect(listSpy).toHaveBeenCalledTimes(1);

    // At the exact boundary, still fresh -> cache hit, no recompute.
    vi.setSystemTime(baseTime + staleWindowMs);
    expect(
      computeLiveFingerprint(realBridge, WS_A, true, false, 'active'),
    ).toBe(fpIdle);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 1ms past the boundary -> activeWorkState becomes 'unknown' -> cache miss!
    vi.setSystemTime(baseTime + staleWindowMs + 1);
    const fpStale = computeLiveFingerprint(
      realBridge,
      WS_A,
      true,
      false,
      'active',
    );
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(fpStale).not.toBe(fpIdle);
    expect(fpStale).toBe(
      hashLiveSessions(
        realBridge,
        realBridge.listWorkspaceSessions(WS_A),
        true,
        false,
        'active',
      ),
    );
  });

  it('isolates cache entries across bridge instances, workspaces, symlinks, and view/archive dimensions', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-iso-'));
    tempDirs.push(tmp);
    const ws1 = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'ws1'), { recursive: true })
        .then(() => path.join(tmp, 'ws1')),
    );
    const ws2 = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'ws2'), { recursive: true })
        .then(() => path.join(tmp, 'ws2')),
    );
    const link = path.join(tmp, 'link');
    await fs.symlink(ws1, link);

    const { bridge: bridge1 } = makeRealBridge(ws1);
    const { bridge: bridge2 } = makeRealBridge(ws1);

    const s1 = await bridge1.spawnOrAttach({ workspaceCwd: ws1 });
    await bridge1.updateSessionMetadata(s1.sessionId, {
      displayName: 'Bridge 1 Session',
    });

    const fpB1 = computeLiveFingerprint(bridge1, ws1, true, false, 'active');
    const fpB2 = computeLiveFingerprint(bridge2, ws1, true, false, 'active');
    expect(fpB1).not.toBe(fpB2);

    // Different workspace on same bridge returns empty-list fingerprint
    const fpWs2 = computeLiveFingerprint(bridge1, ws2, true, false, 'active');
    expect(fpWs2).toBe(hashLiveSessions(bridge1, [], true, false, 'active'));
    expect(fpWs2).not.toBe(fpB1);

    // Symlink retargeting immediately invalidates
    const fpLinkWs1 = computeLiveFingerprint(
      bridge1,
      link,
      true,
      false,
      'active',
    );
    expect(fpLinkWs1).toBe(fpB1);
    await fs.unlink(link);
    await fs.symlink(ws2, link);
    const fpLinkWs2 = computeLiveFingerprint(
      bridge1,
      link,
      true,
      false,
      'active',
    );
    expect(fpLinkWs2).toBe(fpWs2);

    // View / archive dimension isolation: archived+!liveOnly bypasses live hash,
    // while liveOnly+archived still hashes live sessions.
    expect(computeLiveFingerprint(bridge1, ws1, true, false, 'archived')).toBe(
      'no-live',
    );
    expect(computeLiveFingerprint(bridge1, ws1, false, false, 'active')).toBe(
      'no-live',
    );
    expect(computeLiveFingerprint(bridge1, ws1, false, true, 'archived')).toBe(
      fpB1,
    );

    // Distinct (mergeLive, liveOnly, archiveState) tuples use distinct cache slots.
    const spy = vi.spyOn(bridge1, 'listWorkspaceSessions');
    clearLiveFingerprintCache();
    computeLiveFingerprint(bridge1, ws1, true, false, 'active');
    computeLiveFingerprint(bridge1, ws1, false, true, 'active');
    computeLiveFingerprint(bridge1, ws1, false, true, 'archived');
    expect(spy).toHaveBeenCalledTimes(3);
    computeLiveFingerprint(bridge1, ws1, true, false, 'active');
    computeLiveFingerprint(bridge1, ws1, false, true, 'active');
    computeLiveFingerprint(bridge1, ws1, false, true, 'archived');
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('survives a symlink retarget away and back (ABA) without serving the away-phase digest', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-aba-'));
    tempDirs.push(tmp);
    const home = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'home'), { recursive: true })
        .then(() => path.join(tmp, 'home')),
    );
    const away = await fs.realpath(
      await fs
        .mkdir(path.join(tmp, 'away'), { recursive: true })
        .then(() => path.join(tmp, 'away')),
    );
    const link = path.join(tmp, 'link');
    await fs.symlink(home, link);

    const { bridge } = makeRealBridge(home);
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: home });
    await bridge.updateSessionMetadata(spawned.sessionId, {
      displayName: 'ABA session',
    });

    const fpHome = computeLiveFingerprint(bridge, home, true, false, 'active');
    const fpLinkHome = computeLiveFingerprint(
      bridge,
      link,
      true,
      false,
      'active',
    );
    expect(fpLinkHome).toBe(fpHome);
    const verHome = bridge.getLiveSessionSummaryVersion!(link);
    expect(verHome.workspaceMatched).toBe(true);

    // A: retarget away with no bridge mutation at all.
    await fs.unlink(link);
    await fs.symlink(away, link);
    const verAway = bridge.getLiveSessionSummaryVersion!(link);
    expect(verAway.workspaceMatched).toBe(false);
    const fpAway = computeLiveFingerprint(bridge, link, true, false, 'active');
    expect(fpAway).not.toBe(fpHome);
    expect(fpAway).toBe(
      hashLiveSessions(
        bridge,
        bridge.listWorkspaceSessions(link),
        true,
        false,
        'active',
      ),
    );

    // B: retarget back, still with no bridge mutation. The revision returns to
    // its home value, so the home-phase cache entry becomes valid again — it
    // must yield the home digest, never the away-phase one.
    await fs.unlink(link);
    await fs.symlink(home, link);
    const verBack = bridge.getLiveSessionSummaryVersion!(link);
    expect(verBack.workspaceMatched).toBe(true);
    expect(verBack.revision).toBe(verHome.revision);
    const fpBack = computeLiveFingerprint(bridge, link, true, false, 'active');
    expect(fpBack).not.toBe(fpAway);
    expect(fpBack).toBe(fpHome);
    expect(fpBack).toBe(
      hashLiveSessions(
        bridge,
        bridge.listWorkspaceSessions(link),
        true,
        false,
        'active',
      ),
    );

    // A real mutation after the ABA round-trip must still invalidate.
    await bridge.updateSessionMetadata(spawned.sessionId, {
      displayName: 'ABA mutated',
    });
    const fpMutated = computeLiveFingerprint(
      bridge,
      link,
      true,
      false,
      'active',
    );
    expect(fpMutated).not.toBe(fpBack);
    expect(fpMutated).toBe(
      hashLiveSessions(
        bridge,
        bridge.listWorkspaceSessions(link),
        true,
        false,
        'active',
      ),
    );
  });

  it('keeps workspaces in separate cache slots even when the version hook ignores its workspace argument', () => {
    // The hook contract is per-workspace, but a custom bridge may return a
    // workspace-independent token. The cache key must still separate the
    // workspaces, otherwise the second one reuses the first one's digest.
    const rowsByWorkspace = new Map<string, BridgeSessionSummary[]>([
      [WS_A, [summary('ws-a-1', { displayName: 'workspace A' })]],
      [WS_B, [summary('ws-b-1', { displayName: 'workspace B' })]],
    ]);
    const listFn = vi.fn((cwd: string) => rowsByWorkspace.get(cwd) ?? []);
    const bridge = {
      listWorkspaceSessions: listFn,
      // Deliberately ignores the workspace argument.
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-shared',
        revision: 4,
        workspaceMatched: true,
      }),
    } as unknown as AcpSessionBridge;

    const fpA = computeLiveFingerprint(bridge, WS_A, true, false, 'active');
    const fpB = computeLiveFingerprint(bridge, WS_B, true, false, 'active');
    expect(fpA).not.toBe(fpB);
    expect(fpA).toBe(
      hashLiveSessions(
        bridge,
        rowsByWorkspace.get(WS_A)!,
        true,
        false,
        'active',
      ),
    );
    expect(fpB).toBe(
      hashLiveSessions(
        bridge,
        rowsByWorkspace.get(WS_B)!,
        true,
        false,
        'active',
      ),
    );

    // Each workspace keeps its own slot: re-reading either one is a cache hit.
    listFn.mockClear();
    expect(computeLiveFingerprint(bridge, WS_A, true, false, 'active')).toBe(
      fpA,
    );
    expect(computeLiveFingerprint(bridge, WS_B, true, false, 'active')).toBe(
      fpB,
    );
    expect(listFn).not.toHaveBeenCalled();
  });

  it('tracks pageSessionIds retirement fence transitions independently without re-projecting live sessions', () => {
    const sessions = [summary('s-1'), summary('s-2')];
    const fenced = new Set<string>();
    const listMock = vi.fn(() => sessions);
    const versionedBridge = {
      listWorkspaceSessions: listMock,
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-1',
        revision: 1,
        workspaceMatched: true,
      }),
      getSessionRetirement: (id: string) =>
        fenced.has(id)
          ? {
              sessionId: id,
              eventEpoch: 'e',
              operationId: 'op',
              state: 'retiring' as const,
            }
          : undefined,
    } as unknown as AcpSessionBridge;

    const fpActive = (ids: string[]) =>
      computeLiveFingerprint(versionedBridge, WS_A, true, false, 'active', ids);
    const fullActive = (ids: string[]) =>
      hashLiveSessions(versionedBridge, sessions, true, false, 'active', ids);
    const fpArch = (ids: string[]) =>
      computeLiveFingerprint(
        versionedBridge,
        WS_A,
        true,
        false,
        'archived',
        ids,
      );

    const fpUnfenced = fpActive(['s-1', 's-2']);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fpUnfenced).toBe(fullActive(['s-1', 's-2']));

    // Fence enters s-1 -> fingerprint MUST change without calling listWorkspaceSessions again.
    fenced.add('s-1');
    const fpFence1 = fpActive(['s-1', 's-2']);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fpFence1).not.toBe(fpUnfenced);
    expect(fpFence1).toBe(fullActive(['s-1', 's-2']));

    // Fence enters s-2 too -> order-independent and matches hashLiveSessions.
    fenced.add('s-2');
    const fpFence12 = fpActive(['s-2', 's-1']);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fpFence12).not.toBe(fpFence1);
    expect(fpFence12).toBe(fullActive(['s-1', 's-2']));
    expect(fpArch(['s-2', 's-1'])).toBe('fenced:s-1,s-2');

    // Fence clears completely -> returns exact original unfenced digest.
    fenced.clear();
    const fpCleared = fpActive(['s-1', 's-2']);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fpCleared).toBe(fpUnfenced);
    expect(fpArch(['s-1', 's-2'])).toBe('no-live');
  });

  it('safely falls back to full recomputation for mock, unversioned, malformed, torn, or throwing bridges', () => {
    const activeFp = (b: AcpSessionBridge, ws = WS_A) =>
      computeLiveFingerprint(b, ws, true, false, 'active');

    // 1. Mock bridge without getLiveSessionSummaryVersion
    const rows = [summary('m-1', { displayName: 'v1' })];
    const unversionedList = vi.fn(() => rows);
    const mockBridge = {
      listWorkspaceSessions: unversionedList,
    } as unknown as AcpSessionBridge;
    const fp1 = activeFp(mockBridge);
    rows[0] = summary('m-1', { displayName: 'v2' });
    const fp2 = activeFp(mockBridge);
    expect(unversionedList).toHaveBeenCalledTimes(2);
    expect(fp1).not.toBe(fp2);

    // 2. Malformed version objects fall back safely without caching
    const malformedVersions: unknown[] = [
      undefined,
      null,
      { generation: '', revision: 0, workspaceMatched: true },
      { generation: 'g', revision: Number.NaN, workspaceMatched: true },
      { generation: 'g', revision: 1.5, workspaceMatched: true },
      { generation: 'g', revision: 0, workspaceMatched: 'yes' },
    ];
    for (const badVersion of malformedVersions) {
      const listFn = vi.fn(() => [summary('bad-1')]);
      const badBridge = {
        listWorkspaceSessions: listFn,
        getLiveSessionSummaryVersion: () =>
          badVersion as BridgeLiveSessionSummaryVersion,
      } as unknown as AcpSessionBridge;
      activeFp(badBridge);
      activeFp(badBridge);
      expect(listFn).toHaveBeenCalledTimes(2);
    }

    // 3. Torn snapshot (version advances mid-read) is never cached
    let tornRev = 1;
    let tornRows = [summary('t-1', { displayName: 'torn' })];
    const tornList = vi.fn(() => {
      if (tornRev === 1) tornRev = 2;
      return tornRows;
    });
    const tornBridge = {
      listWorkspaceSessions: tornList,
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-torn',
        revision: tornRev,
        workspaceMatched: true,
      }),
    } as unknown as AcpSessionBridge;
    const fpTorn = activeFp(tornBridge);
    tornRows = [summary('t-1', { displayName: 'settled' })];
    const fpSettled = activeFp(tornBridge);
    expect(tornList).toHaveBeenCalledTimes(2);
    expect(fpSettled).not.toBe(fpTorn);
    expect(activeFp(tornBridge)).toBe(fpSettled);
    expect(tornList).toHaveBeenCalledTimes(2);

    // 3b. Custom bridge reusing the same mutable version object across reads
    // must not let an in-place revision bump during listWorkspaceSessions cache
    // the pre-mutation summary under the post-mutation revision.
    const reusedToken = {
      generation: 'gen-reused',
      revision: 2,
      workspaceMatched: true,
    };
    let reusedRows = [summary('r-1', { displayName: 'stale' })];
    const reusedList = vi.fn(() => {
      const snapshot = reusedRows;
      if (reusedToken.revision === 2) {
        reusedRows = [summary('r-1', { displayName: 'fresh-pr-99' })];
        reusedToken.revision = 3;
      }
      return snapshot;
    });
    const reusedBridge = {
      listWorkspaceSessions: reusedList,
      getLiveSessionSummaryVersion: () => reusedToken,
    } as unknown as AcpSessionBridge;
    const fpBeforeMut = activeFp(reusedBridge);
    const fpAfterMut = activeFp(reusedBridge);
    expect(reusedList).toHaveBeenCalledTimes(2);
    expect(fpAfterMut).not.toBe(fpBeforeMut);
    // Once revision 3 settles without mid-read mutation, subsequent reads reuse cache.
    expect(activeFp(reusedBridge)).toBe(fpAfterMut);
    expect(reusedList).toHaveBeenCalledTimes(2);

    // 4. Throwing version or listWorkspaceSessions fails closed with undefined
    const throwingVersionBridge = {
      listWorkspaceSessions: vi.fn(() => []),
      getLiveSessionSummaryVersion: () => {
        throw new Error('EACCES');
      },
    } as unknown as AcpSessionBridge;
    expect(activeFp(throwingVersionBridge)).toBeUndefined();

    const throwingListBridge = {
      listWorkspaceSessions: () => {
        throw new Error('boom');
      },
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-err',
        revision: 0,
        workspaceMatched: true,
      }),
    } as unknown as AcpSessionBridge;
    expect(activeFp(throwingListBridge)).toBeUndefined();

    // 5. Per-bridge workspace cache stays bounded (evicts oldest beyond cap)
    const boundedList = vi.fn(() => [summary('b-1')]);
    const boundedBridge = {
      listWorkspaceSessions: boundedList,
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-cap',
        revision: 1,
        workspaceMatched: true,
      }),
    } as unknown as AcpSessionBridge;
    for (let i = 0; i < 70; i++) {
      activeFp(boundedBridge, `${WS_B}/${i}`);
    }
    expect(boundedList).toHaveBeenCalledTimes(70);
    activeFp(boundedBridge, `${WS_B}/69`);
    expect(boundedList).toHaveBeenCalledTimes(70);
    activeFp(boundedBridge, `${WS_B}/0`);
    expect(boundedList).toHaveBeenCalledTimes(71);
  });

  it('recomputes when only workspaceMatched flips at the same generation and revision', () => {
    // The version contract is the full (generation, revision, workspaceMatched)
    // tuple. A workspaceMatched-only flip must invalidate even though the
    // production bridge would also empty an unmatched workspace's list.
    let matched = true;
    let rows = [summary('wm-1', { displayName: 'matched workspace' })];
    const listFn = vi.fn(() => rows);
    const bridge = {
      listWorkspaceSessions: listFn,
      getLiveSessionSummaryVersion: () => ({
        generation: 'gen-wm',
        revision: 7,
        workspaceMatched: matched,
      }),
    } as unknown as AcpSessionBridge;

    const fpMatched = computeLiveFingerprint(
      bridge,
      WS_A,
      true,
      false,
      'active',
    );
    expect(listFn).toHaveBeenCalledTimes(1);

    matched = false;
    rows = [summary('wm-1', { displayName: 'unmatched workspace' })];
    const fpUnmatched = computeLiveFingerprint(
      bridge,
      WS_A,
      true,
      false,
      'active',
    );
    expect(listFn).toHaveBeenCalledTimes(2);
    expect(fpUnmatched).not.toBe(fpMatched);
    expect(fpUnmatched).toBe(
      hashLiveSessions(bridge, rows, true, false, 'active'),
    );

    // Flipping back must recompute again rather than reuse the matched digest.
    matched = true;
    rows = [summary('wm-1', { displayName: 'matched workspace' })];
    expect(computeLiveFingerprint(bridge, WS_A, true, false, 'active')).toBe(
      fpMatched,
    );
    expect(listFn).toHaveBeenCalledTimes(3);
  });

  it('invalidates a warm private-thread fingerprint on publish, activity flip, and release', async () => {
    const bridge = createAcpSessionBridge({
      boundWorkspace: WS_A,
      sessionScope: 'thread',
    });
    bridges.push(bridge);
    const sessionId = '77777777-7777-4777-8777-777777777777';
    let busy = false;
    const slot = bridge.reservePrivateSession!(
      sessionId,
      WS_A,
      'spawn',
      async () => {},
    );
    const read = () =>
      computeLiveFingerprint(bridge, WS_A, true, false, 'active');
    const empty = read();
    slot.publish(
      '88888888-8888-4888-8888-888888888888',
      '2026-12-22T00:00:00.000Z',
      () => busy,
    );
    const idle = read();
    expect(idle).not.toBe(empty);
    expect(read()).toBe(idle);
    busy = true;
    slot.markActivityChanged();
    const active = read();
    expect(active).not.toBe(idle);
    busy = false;
    slot.markActivityChanged();
    expect(read()).toBe(idle);
    slot.release();
    const released = read();
    expect(released).not.toBe(idle);
    expect(released).toBe(empty);
  });

  it('does not retain cached bridge instances in memory after callers drop references', async () => {
    const ref = (() => {
      const transientBridge = {
        listWorkspaceSessions: () => [summary('gc-1')],
        getLiveSessionSummaryVersion: () => ({
          generation: 'gen-gc',
          revision: 1,
          workspaceMatched: true,
        }),
      } as unknown as AcpSessionBridge;
      const fp = computeLiveFingerprint(
        transientBridge,
        WS_A,
        true,
        false,
        'active',
      );
      expect(fp).toBeDefined();
      return new WeakRef(transientBridge);
    })();
    expect(await collectedAfterGc(ref)).toBe(true);
  });
});
