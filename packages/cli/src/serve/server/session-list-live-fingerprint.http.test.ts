/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PROTOCOL_VERSION,
  type InitializeResponse,
} from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  ACTIVE_WORK_STALE_INTERVALS,
  createAcpSessionBridge,
} from '@qwen-code/acp-bridge';
import {
  makeChannel,
  type ChannelHandle,
  type FakeAgentOpts,
} from '@qwen-code/acp-bridge/internal/testUtils';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';
import { clearPersistedSessionListCacheForTest } from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';
import { clearLiveFingerprintCache } from './session-list-live-fingerprint.js';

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

describe('HTTP GET /workspaces/:cwd/sessions fast-304 live fingerprint reuse', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let prevRuntimeDir: string | undefined;
  const bridges: AcpSessionBridge[] = [];

  const sessionA = '550e8400-e29b-41d4-a716-446655440901';
  const sessionB = '550e8400-e29b-41d4-a716-446655440902';

  async function writeTranscript(
    sessionId: string,
    text: string,
    timestamp = '2026-06-01T00:00:00.000Z',
  ): Promise<void> {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  function makeHarness(agentOpts: FakeAgentOpts = {}) {
    let handle!: ChannelHandle;
    const bridge = createAcpSessionBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => {
        handle = makeChannel(agentOpts);
        return handle.channel;
      },
    });
    bridges.push(bridge);

    const port = 43219;
    const token = 'live-fp-http-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      {
        bridge,
        boundWorkspace: workspaceCwd,
        primaryWorkspaceTrusted: true,
      },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
    return { bridge, getHandle: () => handle, get };
  }

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'live-fp-http-'));
    workspaceCwd = await fs.realpath(
      await fs
        .mkdir(path.join(tmpRoot, 'workspace'), { recursive: true })
        .then(() => path.join(tmpRoot, 'workspace')),
    );
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
    chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (bridges.length > 0) {
      await bridges
        .pop()!
        .shutdown()
        .catch(() => undefined);
    }
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    if (prevRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    }
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('skips repeated live projections across idle HTTP 304 polls and immediately returns 200 on metadata, volatile, PR, or retirement changes', async () => {
    await writeTranscript(sessionA, 'session A');
    await writeTranscript(sessionB, 'session B', '2026-06-01T00:01:00.000Z');

    const ids = [sessionA, sessionB];
    let idx = 0;
    const promptGate = deferred<{ stopReason: 'end_turn' }>();
    const { bridge, get } = makeHarness({
      newSessionImpl: async () => ({
        sessionId: ids[idx++] ?? `extra-${idx}`,
      }),
      promptImpl: async () => promptGate.promise,
    });

    const sA = await bridge.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
    });
    await bridge.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
    });

    // Wait past the 50ms coarse FS clock window so the persisted chats/ cache
    // settles and subsequent conditional requests take the fast-304 short-circuit.
    await new Promise((r) => setTimeout(r, 80));

    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;
    const first = await get(url).expect(200);
    let etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"sl-/);

    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    clearLiveFingerprintCache();

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const listSpy = vi.spyOn(bridge, 'listWorkspaceSessions');

    // First fast-304 primes the live fingerprint cache (1 listWorkspaceSessions call,
    // 0 persisted lookups); subsequent idle fast-304s reuse it with 0 extra calls.
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 8; i++) {
      await get(url).set('If-None-Match', etag).expect(304);
    }
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 1. displayName change invalidates fast-304 -> 200 OK
    await bridge.updateSessionMetadata(sA.sessionId, {
      displayName: 'Updated via HTTP test',
    });
    const afterRename = await get(url).set('If-None-Match', etag).expect(200);
    expect(afterRename.headers['etag']).not.toBe(etag);
    const renamedRow = afterRename.body.sessions.find(
      (row: { sessionId: string }) => row.sessionId === sessionA,
    );
    expect(renamedRow?.displayName).toBe('Updated via HTTP test');
    etag = afterRename.headers['etag'] as string;

    // 2. Volatile prompt active (NO catalogVersion bump) invalidates fast-304 -> 200 OK
    const catBeforePrompt = bridge.getSessionCatalogVersion().revision;
    const promptPromise = bridge.sendPrompt(sA.sessionId, {
      sessionId: sA.sessionId,
      prompt: [{ type: 'text', text: 'working' }],
    });
    await waitForCondition(
      () => bridge.getSessionSummary(sA.sessionId).hasActivePrompt,
    );
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBeforePrompt);

    const duringPrompt = await get(url).set('If-None-Match', etag).expect(200);
    const activeRow = duringPrompt.body.sessions.find(
      (row: { sessionId: string }) => row.sessionId === sessionA,
    );
    expect(activeRow?.hasActivePrompt).toBe(true);
    etag = duringPrompt.headers['etag'] as string;

    promptGate.resolve({ stopReason: 'end_turn' });
    await promptPromise;
    await waitForCondition(
      () => !bridge.getSessionSummary(sA.sessionId).hasActivePrompt,
    );
    const afterPrompt = await get(url).set('If-None-Match', etag).expect(200);
    etag = afterPrompt.headers['etag'] as string;

    // 3. reconcileSessionPrs (NO catalogVersion bump) invalidates fast-304 -> 200 OK
    const catBeforePr = bridge.getSessionCatalogVersion().revision;
    bridge.reconcileSessionPrs!(sA.sessionId, [
      {
        number: 99,
        url: 'https://github.com/org/repo/pull/99',
        source: 'create',
        state: 'open',
      },
    ]);
    expect(bridge.getSessionCatalogVersion().revision).toBe(catBeforePr);
    const afterPr = await get(url).set('If-None-Match', etag).expect(200);
    const prRow = afterPr.body.sessions.find(
      (row: { sessionId: string }) => row.sessionId === sessionA,
    );
    expect(prRow?.prs?.[0]?.number).toBe(99);
    etag = afterPr.headers['etag'] as string;

    // Prime idle fast-304 again, then inject a retirement fence on sessionB.
    await new Promise((r) => setTimeout(r, 80));
    clearLiveFingerprintCache();
    lookupSpy.mockClear();
    listSpy.mockClear();
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);

    const origRetirement = bridge.getSessionRetirement?.bind(bridge);
    let fenced = true;
    bridge.getSessionRetirement = (id: string, operationId?: string) => {
      if (fenced && id === sessionB) {
        return {
          sessionId: id,
          eventEpoch: 'e-1',
          operationId: operationId ?? 'op-1',
          state: 'retiring',
        };
      }
      return origRetirement?.(id, operationId);
    };

    // Injecting a retirement fence on sessionB MUST bypass fast-304 and force
    // a slow-path rebuild (lookupSpy transitions from 0 -> 1) even though the
    // cached live summary revision itself did not advance.
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    fenced = false;
  });

  it('invalidates cached HTTP 304 when activeWorkState expires purely by wall-clock time', async () => {
    await writeTranscript(sessionA, 'active work session');

    const intervalMs = ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS;
    const staleWindowMs = intervalMs * ACTIVE_WORK_STALE_INTERVALS;
    const { bridge, getHandle, get } = makeHarness({
      initializeImpl: () => makeActiveWorkInit(intervalMs),
      newSessionImpl: async () => ({ sessionId: sessionA }),
    });

    await bridge.spawnOrAttach({ workspaceCwd, sessionScope: 'thread' });
    await new Promise((r) => setTimeout(r, 80));
    // Keep Date strictly ahead of the real filesystem mtime on chats/ so
    // persisted-cache coarse-clock checks settle and enter fast-304.
    const baseTime = Date.now() + 10_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(baseTime);

    await getHandle().agentConnection.extNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        seq: 1,
        sessions: [
          {
            sessionId: sessionA,
            holds: [],
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    );
    await waitForCondition(
      () => bridge.getSessionSummary(sessionA).activeWorkState === 'idle',
    );

    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;
    const first = await get(url).expect(200);
    const etag = first.headers['etag'] as string;
    expect(first.body.sessions[0]?.activeWorkState).toBe('idle');

    // Settle any lazily written sidecar & watcher state before asserting fast-304.
    await new Promise((r) => setTimeout(r, 80));
    vi.setSystemTime(baseTime + 1_000);
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    vi.setSystemTime(baseTime + 1_100);
    clearLiveFingerprintCache();

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const listSpy = vi.spyOn(bridge, 'listWorkspaceSessions');
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // At the exact inclusive freshness boundary, still fast-304 with 0 extra scans.
    vi.setSystemTime(baseTime + staleWindowMs);
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 1ms past the boundary without any write -> 200 OK with activeWorkState: 'unknown'.
    vi.setSystemTime(baseTime + staleWindowMs + 1);
    const expired = await get(url).set('If-None-Match', etag).expect(200);
    expect(expired.headers['etag']).not.toBe(etag);
    expect(expired.body.sessions[0]?.activeWorkState).toBe('unknown');
  });

  it('reuses cached HTTP 304 across 15s steady-state idle heartbeats during 30s polling, then invalidates after 45s+1ms silence and on recovery', async () => {
    await writeTranscript(sessionA, 'steady heartbeat session');

    const intervalMs = ACTIVE_WORK_HEARTBEAT_INTERVAL_MS;
    const staleWindowMs = intervalMs * ACTIVE_WORK_STALE_INTERVALS;
    const { bridge, getHandle, get } = makeHarness({
      initializeImpl: () => makeActiveWorkInit(intervalMs),
      newSessionImpl: async () => ({ sessionId: sessionA }),
    });

    await bridge.spawnOrAttach({ workspaceCwd, sessionScope: 'thread' });
    await new Promise((r) => setTimeout(r, 80));
    const baseTime = Date.now() + 10_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(baseTime);

    let seq = 0;
    const sendIdleHeartbeat = async () => {
      seq += 1;
      await getHandle().agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq,
          sessions: [
            {
              sessionId: sessionA,
              holds: [],
              hasRunningBackgroundTasks: false,
            },
          ],
        },
      );
      await waitForCondition(
        () => bridge.getSessionSummary(sessionA).activeWorkState === 'idle',
      );
    };

    await sendIdleHeartbeat();

    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;
    const first = await get(url).expect(200);
    const etag = first.headers['etag'] as string;
    expect(first.body.sessions[0]?.activeWorkState).toBe('idle');

    // Settle watcher/sidecar state and prime the fast-304 live fingerprint cache.
    await new Promise((r) => setTimeout(r, 80));
    vi.setSystemTime(baseTime + 1_000);
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    vi.setSystemTime(baseTime + 1_100);
    clearLiveFingerprintCache();

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const listSpy = vi.spyOn(bridge, 'listWorkspaceSessions');
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);

    const revAfterPrime =
      bridge.getLiveSessionSummaryVersion!(workspaceCwd).revision;

    // Simulate default 15s ACP heartbeats with 30s Web Shell overview polling
    // at 30s, 60s, 90s, and 120s: all 4/4 conditional polls must reuse cache
    // with 0 additional listWorkspaceSessions scans.
    for (let elapsed = intervalMs; elapsed <= 120_000; elapsed += intervalMs) {
      vi.setSystemTime(baseTime + elapsed);
      await sendIdleHeartbeat();
      if (elapsed % 30_000 === 0) {
        await get(url).set('If-None-Match', etag).expect(304);
      }
    }
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(bridge.getLiveSessionSummaryVersion!(workspaceCwd).revision).toBe(
      revAfterPrime,
    );

    // Stop heartbeats after t=120s: at exact 45s boundary (165s) still 304,
    // at 45s + 1ms (165_001ms) immediately returns 200 OK with 'unknown'.
    vi.setSystemTime(baseTime + 120_000 + staleWindowMs);
    await get(url).set('If-None-Match', etag).expect(304);
    expect(listSpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(baseTime + 120_000 + staleWindowMs + 1);
    const expired = await get(url).set('If-None-Match', etag).expect(200);
    expect(expired.headers['etag']).not.toBe(etag);
    expect(expired.body.sessions[0]?.activeWorkState).toBe('unknown');
    const expiredEtag = expired.headers['etag'] as string;

    // Resuming heartbeat recovers activeWorkState back to 'idle' -> 200 OK.
    vi.setSystemTime(baseTime + 120_000 + staleWindowMs + 5_000);
    await sendIdleHeartbeat();
    const recovered = await get(url)
      .set('If-None-Match', expiredEtag)
      .expect(200);
    expect(recovered.headers['etag']).not.toBe(expiredEtag);
    expect(recovered.body.sessions[0]?.activeWorkState).toBe('idle');
  });

  it('never caches a stale summary under a newer revision when a custom bridge reuses a mutable version object', async () => {
    await writeTranscript(sessionA, 'reused version token session');

    const { bridge, get } = makeHarness({
      newSessionImpl: async () => ({ sessionId: sessionA }),
    });
    const sA = await bridge.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
    });
    await new Promise((r) => setTimeout(r, 80));

    const origGetVersion = bridge.getLiveSessionSummaryVersion!.bind(bridge);
    const reusedToken = { ...origGetVersion(workspaceCwd) };
    bridge.getLiveSessionSummaryVersion = (cwd: string) =>
      Object.assign(reusedToken, origGetVersion(cwd));

    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;
    const first = await get(url).expect(200);
    const etag = first.headers['etag'] as string;

    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    clearLiveFingerprintCache();

    // Mutate PR state mid-read after capturing the stale snapshot so the
    // reused version token advances in place between before/after checks.
    const origList = bridge.listWorkspaceSessions.bind(bridge);
    let injected = false;
    bridge.listWorkspaceSessions = (cwd: string) => {
      const staleSnapshot = origList(cwd);
      if (!injected) {
        injected = true;
        bridge.reconcileSessionPrs!(sA.sessionId, [
          {
            number: 99,
            url: 'https://github.com/org/repo/pull/99',
            source: 'create',
            state: 'open',
          },
        ]);
      }
      return staleSnapshot;
    };

    // First conditional request observes the torn read and must NOT cache it
    // under the new revision; second request with the old ETag must return 200.
    await get(url).set('If-None-Match', etag).expect(304);
    const second = await get(url).set('If-None-Match', etag).expect(200);
    expect(second.headers['etag']).not.toBe(etag);
    const updatedRow = second.body.sessions.find(
      (row: { sessionId: string }) => row.sessionId === sessionA,
    );
    expect(updatedRow?.prs?.[0]?.number).toBe(99);
  });
});
