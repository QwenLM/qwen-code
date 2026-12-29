/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '../index.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  WorkspaceDrainingError,
} from '../bridgeErrors.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { createApprovalModeGuardTracker } from './approval-mode-guard.js';
import { SessionRetirementLedger } from './session-retirement.js';

const MODE_CHANGED = /approval mode changed during delegation/i;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeModes(currentModeId: ApprovalMode) {
  return {
    currentModeId,
    availableModes: [
      { id: ApprovalMode.DEFAULT, name: 'Default' },
      { id: ApprovalMode.YOLO, name: 'YOLO' },
      { id: ApprovalMode.PLAN, name: 'Plan' },
    ],
  };
}

describe('approval mode guard tracker', () => {
  function setup() {
    type TestEntry = {
      approvalModePublishGeneration: number;
      currentApprovalMode?: string;
      planExecutionMode?: string;
    };
    const entry: TestEntry = { approvalModePublishGeneration: 0 };
    let liveEntry = entry;
    const reload = { generation: 0, inFlight: 0 };
    let currentId: string;
    const hasLiveEntry = (id: string) => id === 'live' || id === currentId;
    let contextReader: (target: TestEntry) => Promise<unknown> = async (
      target,
    ) => ({
      state: { modes: { currentModeId: target.currentApprovalMode } },
    });
    const tracker = createApprovalModeGuardTracker<TestEntry>({
      hasLiveEntry,
      getLiveEntry: (id) => (hasLiveEntry(id) ? liveEntry : undefined),
      assertLiveEntry: () => reload,
      assertBridgeActive: () => {},
      readContext: (target) => contextReader(target),
      applyMode: (e, payload) => {
        e.currentApprovalMode = payload.next;
        e.planExecutionMode = payload.planExecutionMode;
        tracker.recordMode('live', payload.next, payload.planExecutionMode);
      },
      invalidateContext: () => {},
    });
    const capture = (id: string) => {
      currentId = id;
      return tracker.captureGuard(id, { allowIdleEviction: true });
    };
    return {
      tracker,
      reload,
      capture,
      entry,
      setLiveEntry: (e: TestEntry) => {
        liveEntry = e;
      },
      setContextReader: (fn: (target: TestEntry) => Promise<unknown>) => {
        contextReader = fn;
      },
    };
  }

  it('rejects strict non-idle guards while a late roundtrip is pending', () => {
    const { tracker } = setup();
    const strictGuard = tracker.captureGuard('live');
    tracker.trackLateRoundtrip(
      'live',
      new Promise<Record<string, unknown>>(() => {}),
    );
    expect(strictGuard).toThrow(MODE_CHANGED);
  });

  it('reconciles into the replacement live entry after a late switch settles', async () => {
    const { tracker, entry, setLiveEntry, setContextReader } = setup();
    entry.currentApprovalMode = ApprovalMode.YOLO;
    const oldGuard = tracker.captureGuard('live', { allowIdleEviction: true });
    oldGuard({ mode: ApprovalMode.YOLO });
    const late = deferred<Record<string, unknown>>();
    tracker.trackLateRoundtrip('live', late.promise);

    // Caller is evicted and resumed into a fresh entry before the RPC settles.
    const nextEntry: {
      approvalModePublishGeneration: number;
      currentApprovalMode?: string;
    } = {
      approvalModePublishGeneration: 0,
      currentApprovalMode: ApprovalMode.YOLO,
    };
    setLiveEntry(nextEntry);
    setContextReader(async () => ({
      state: { modes: { currentModeId: ApprovalMode.DEFAULT } },
    }));
    late.resolve({ current: ApprovalMode.DEFAULT });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(nextEntry.currentApprovalMode).toBe(ApprovalMode.DEFAULT);
    expect(entry.currentApprovalMode).toBe(ApprovalMode.YOLO);
    expect(oldGuard).toThrow(MODE_CHANGED);

    const freshGuard = tracker.captureGuard('live', {
      allowIdleEviction: true,
    });
    expect(() => freshGuard({ mode: ApprovalMode.DEFAULT })).not.toThrow();
  });

  it('unblocks via watchdog when a switch never settles and re-syncs on late settle', async () => {
    vi.useFakeTimers();
    try {
      const { tracker, entry, setContextReader } = setup();
      entry.currentApprovalMode = ApprovalMode.YOLO;
      const late = deferred<Record<string, unknown>>();
      tracker.trackLateRoundtrip('live', late.promise);
      expect(() =>
        tracker.captureGuard('live', { allowIdleEviction: true }),
      ).toThrow(MODE_CHANGED);
      await vi.advanceTimersByTimeAsync(30_100);
      const during = tracker.captureGuard('live', { allowIdleEviction: true });
      expect(() => during({ mode: ApprovalMode.YOLO })).not.toThrow();

      setContextReader(async () => ({
        state: { modes: { currentModeId: ApprovalMode.DEFAULT } },
      }));
      late.resolve({ current: ApprovalMode.DEFAULT });
      await vi.advanceTimersByTimeAsync(10);
      expect(entry.currentApprovalMode).toBe(ApprovalMode.DEFAULT);
      expect(during).toThrow(MODE_CHANGED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads the current entry when it is replaced mid-confirmation read', async () => {
    const { tracker, entry, setLiveEntry, setContextReader } = setup();
    entry.currentApprovalMode = ApprovalMode.YOLO;
    const nextEntry: {
      approvalModePublishGeneration: number;
      currentApprovalMode?: string;
    } = {
      approvalModePublishGeneration: 0,
      currentApprovalMode: ApprovalMode.DEFAULT,
    };
    let readCount = 0;
    setContextReader(async () => {
      readCount++;
      if (readCount === 1) setLiveEntry(nextEntry);
      return { state: { modes: { currentModeId: ApprovalMode.DEFAULT } } };
    });
    tracker.trackLateRoundtrip('live', Promise.resolve({}));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(readCount).toBe(2);
  });

  it('drops invalid planExecutionMode values from late reads', async () => {
    const { tracker, entry, setContextReader } = setup();
    entry.currentApprovalMode = 'plan';
    const late = deferred<Record<string, unknown>>();
    tracker.trackLateRoundtrip('live', late.promise);
    setContextReader(async () => ({
      state: {
        modes: {
          currentModeId: 'plan',
          _meta: { planExecutionMode: 'plan' },
        },
      },
    }));
    late.resolve({});
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(entry.planExecutionMode).toBeUndefined();
  });

  it('keeps late-roundtrip block until a direct read confirms the child mode', async () => {
    vi.useFakeTimers();
    try {
      const { tracker, entry, setContextReader } = setup();
      entry.currentApprovalMode = ApprovalMode.YOLO;
      const g1 = tracker.captureGuard('live', { allowIdleEviction: true });
      g1({ mode: ApprovalMode.YOLO });
      const late = deferred<Record<string, unknown>>();
      tracker.trackLateRoundtrip('live', late.promise);
      let failuresLeft = 4;
      setContextReader(async () => {
        if (failuresLeft-- > 0) throw new Error('context read failed');
        return { state: { modes: { currentModeId: ApprovalMode.DEFAULT } } };
      });
      late.resolve({ current: ApprovalMode.DEFAULT });
      await vi.advanceTimersByTimeAsync(10);
      expect(failuresLeft).toBe(0);
      expect(() =>
        tracker.captureGuard('live', { allowIdleEviction: true }),
      ).toThrow(MODE_CHANGED);
      expect(g1).toThrow(MODE_CHANGED);

      // Bounded retry timer re-confirms once the child answers again.
      await vi.advanceTimersByTimeAsync(2_100);
      expect(entry.currentApprovalMode).toBe(ApprovalMode.DEFAULT);
      const g2 = tracker.captureGuard('live', { allowIdleEviction: true });
      expect(() => g2({ mode: ApprovalMode.DEFAULT })).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a stale context response if a mode was published during the read', () => {
    const { capture, entry } = setup();
    const guard = capture('live');
    entry.approvalModePublishGeneration++;
    expect(() => guard({ mode: ApprovalMode.YOLO })).toThrow(MODE_CHANGED);
  });

  it('rejects both delegations when concurrent context reads disagree', () => {
    const { capture } = setup();
    const pending = capture('caller');
    const other = capture('caller');
    other({ mode: ApprovalMode.DEFAULT });
    expect(() => pending({ mode: ApprovalMode.YOLO })).toThrow(MODE_CHANGED);
    expect(other).toThrow(MODE_CHANGED);
    const retry = capture('caller');
    retry({ mode: ApprovalMode.YOLO });
    expect(retry).not.toThrow();
  });

  it('shares concurrent plan reads and remembers changes across eviction', () => {
    const { capture, tracker } = setup();
    const before = capture('caller');
    before({ mode: ApprovalMode.DEFAULT });
    const stale = capture('caller');
    tracker.recordOfflineWorkspaceReload(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
    );
    expect(before).toThrow(MODE_CHANGED);
    expect(() => stale({ mode: ApprovalMode.DEFAULT })).toThrow(MODE_CHANGED);
    const first = capture('caller');
    const second = capture('caller');
    const modes = {
      mode: ApprovalMode.PLAN,
      planExecutionMode: ApprovalMode.YOLO,
    };
    first(modes);
    second(modes);
    capture('other');
    tracker.recordMode('caller', ApprovalMode.PLAN, ApprovalMode.YOLO);
    expect(first).not.toThrow();
    expect(second).not.toThrow();
    tracker.recordMode('caller', ApprovalMode.PLAN, ApprovalMode.DEFAULT);
    tracker.recordMode('caller', ApprovalMode.PLAN, ApprovalMode.YOLO);
    expect(first).toThrow(MODE_CHANGED);
    expect(second).toThrow(MODE_CHANGED);
  });

  it('retains live histories and invalidates the oldest evicted guard at capacity', () => {
    const { capture } = setup();
    const live = capture('live');
    const evicted = capture('evicted');
    for (let i = 2; i < 4096; i++) capture(String(i));
    expect(evicted).not.toThrow();
    capture('overflow');
    expect(live).not.toThrow();
    expect(evicted).toThrow(MODE_CHANGED);
  });

  it('checks channel and workspace reloads independently during capture', async () => {
    const { tracker, reload, capture } = setup();
    reload.inFlight++;
    expect(() => capture('live')).toThrow(MODE_CHANGED);
    reload.inFlight--;
    const gate = deferred();
    const otherChannel = { generation: 0, inFlight: 0 };
    const pending = tracker.trackReload(otherChannel, gate.promise);
    expect(() => capture('live')).toThrow(MODE_CHANGED);
    gate.resolve();
    await pending;
    expect(() => capture('live')).not.toThrow();
  });

  it('enforces one-shot observed validation on a captured guard', () => {
    const { capture } = setup();
    const guard = capture('caller');
    expect(() => guard({ mode: ApprovalMode.YOLO })).not.toThrow();
    expect(() => guard({ mode: ApprovalMode.YOLO })).toThrow(MODE_CHANGED);
    expect(guard).not.toThrow();
  });
});

describe('captureSessionApprovalModeGuard with allowIdleEviction', () => {
  const terminationOperations = ['delete', 'kill'];
  if (process.platform !== 'win32') terminationOperations.push('retire');
  it.each(terminationOperations)(
    'blocks pending and confirmed %s',
    async (operation) => {
      const root = mkdtempSync(join(tmpdir(), 'guard-'));
      const sessionId = randomUUID();
      const entered = deferred();
      const release = deferred();
      const v = ACTIVE_WORK_HEARTBEAT_VERSION;
      const handle = makeChannel({
        initializeImpl: () => ({
          protocolVersion: 1,
          _meta: {
            [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1,
            [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
              v,
              intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
              categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
            },
          },
        }),
        newSessionImpl: () => ({ sessionId }),
        extMethodImpl: async (method, params) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
          entered.resolve();
          await release.promise;
          return {
            closed: true,
            holds: [],
            sessionId,
            retirementOperationId: params['retirementOperationId'],
          };
        },
      });
      const bridge = makeBridge({
        boundWorkspace: root,
        artifactSnapshotRuntimeBaseDir: root,
        channelFactory: async () => handle.channel,
      });
      try {
        await bridge.spawnOrAttach({ workspaceCwd: root });
        const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
          allowIdleEviction: true,
        });
        await handle.agentConnection.extNotification(
          ACTIVE_WORK_NOTIFICATION_METHOD,
          { v, seq: 1, sessions: [{ sessionId, holds: [] }] },
        );
        await tick();
        const closing =
          operation === 'retire'
            ? bridge.retireSessionIfIdle!({
                sessionId,
                operationId: randomUUID(),
                eventEpoch: bridge.getSessionEventEpoch(sessionId),
              })
            : operation === 'kill'
              ? bridge.killSession(sessionId)
              : bridge.closeSession(sessionId, undefined, {
                  forDeletion: true,
                });
        await entered.promise;
        expect(guard).toThrow(SessionNotFoundError);
        release.resolve();
        const result = await closing;
        if (operation === 'retire')
          expect(result).toMatchObject({ state: 'retired' });
        expect(bridge.sessionCount).toBe(0);
        expect(guard).toThrow(SessionNotFoundError);
      } finally {
        release.resolve();
        await bridge.shutdown();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('restores the guard after definitive refusal, not after channel exit', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose)
          throw new RequestError(-32603, 'refused');
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
        allowIdleEviction: true,
      });
      await expect(bridge.killSession(sessionId)).resolves.toBe(false);
      expect(guard).not.toThrow();
      await expect(
        bridge.closeSession(sessionId, undefined, { forDeletion: true }),
      ).rejects.toThrow(/refused/);
      expect(guard).not.toThrow();
      handle.crash({ exitCode: 1, signalCode: null });
      await tick();
      expect(bridge.sessionCount).toBe(0);
      expect(guard).toThrow(SessionNotFoundError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps default strict guard failing with SessionNotFoundError after idle close or reload', async () => {
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'fake', version: '0' },
            authMethods: [],
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'strict-session',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const strictGuard = bridge.captureSessionApprovalModeGuard(
        spawned.sessionId,
      );

      await bridge.detachClient(spawned.sessionId, spawned.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(() => strictGuard()).toThrow(SessionNotFoundError);

      await bridge.resumeSession({
        sessionId: spawned.sessionId,
        workspaceCwd: WS_A,
      });
      expect(bridge.sessionCount).toBe(1);
      expect(() => strictGuard()).toThrow(SessionNotFoundError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('survives idle eviction and same-mode reload into a fresh SessionEntry', async () => {
    const persistedMode = ApprovalMode.YOLO;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'fake', version: '0' },
            authMethods: [],
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'caller-evict',
            modes: makeModes(persistedMode),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(persistedMode),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode)
              return { previous: persistedMode, current: persistedMode };
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const callerGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );

      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(() => callerGuard()).not.toThrow();

      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
        approvalMode: persistedMode,
      });
      expect(bridge.sessionCount).toBe(1);
      expect(() => callerGuard()).not.toThrow();

      await bridge.closeSession(caller.sessionId, undefined, {
        reason: 'sub_session_delivery',
      });
      expect(bridge.sessionCount).toBe(0);
      expect(() => callerGuard()).not.toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects when an evicted caller restores with a different approval mode, even after re-eviction or A-B-A restore', async () => {
    let persistedMode = ApprovalMode.YOLO;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'fake', version: '0' },
            authMethods: [],
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'caller-aba',
            modes: makeModes(persistedMode),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(persistedMode),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode)
              return { previous: persistedMode, current: persistedMode };
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const callerGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );

      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);

      persistedMode = ApprovalMode.PLAN;
      const resumedPlan = await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(() => callerGuard()).toThrow(MODE_CHANGED);

      // Re-evicting and even restoring back to the original mode must stay rejected.
      await bridge.detachClient(caller.sessionId, resumedPlan.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(() => callerGuard()).toThrow(MODE_CHANGED);

      persistedMode = ApprovalMode.YOLO;
      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(() => callerGuard()).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });

  it.each(['before', 'after'])(
    'rejects mode changes on a resumed caller closed %s the RPC settles',
    async (when) => {
      let persistedMode = ApprovalMode.DEFAULT;
      const modeGate = deferred();
      const entered = deferred();
      let nextId = 1;
      const bridge = makeBridge({
        sessionScope: 'thread',
        maxDetachedRetainedSessions: 0,
        sessionPromptSettledCloseGraceMs: 0,
        channelFactory: async () =>
          makeChannel({
            initializeImpl: () => ({
              protocolVersion: 1,
              agentInfo: { name: 'fake', version: '0' },
              authMethods: [],
              agentCapabilities: { loadSession: true },
            }),
            newSessionImpl: () => ({
              sessionId: `caller-reloaded-change-${nextId++}`,
              modes: makeModes(persistedMode),
            }),
            resumeSessionImpl: () => ({
              modes: makeModes(persistedMode),
            }),
            extMethodImpl: async (method, params) => {
              if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
                return { closed: true };
              }
              if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
                const previous = persistedMode;
                const next = params['mode'] as ApprovalMode;
                entered.resolve();
                await modeGate.promise;
                persistedMode = next;
                return { previous, current: next };
              }
              return {};
            },
          }).channel,
      });
      try {
        const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const callerGuard = bridge.captureSessionApprovalModeGuard(
          caller.sessionId,
          { allowIdleEviction: true },
        );

        await bridge.detachClient(caller.sessionId, caller.clientId);
        expect(bridge.sessionCount).toBe(0);

        const resumed = await bridge.resumeSession({
          sessionId: caller.sessionId,
          workspaceCwd: WS_A,
        });
        expect(() => callerGuard()).not.toThrow();

        const liveGuard = bridge.captureSessionApprovalModeGuard(
          caller.sessionId,
          {
            allowIdleEviction: true,
          },
        );
        if (when === 'before')
          await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const changePromise = bridge.setSessionApprovalMode(
          caller.sessionId,
          ApprovalMode.YOLO,
          { persist: false },
        );
        await entered.promise;
        expect(liveGuard).toThrow(MODE_CHANGED);
        expect(callerGuard).toThrow(MODE_CHANGED);

        if (when === 'before') {
          await bridge.closeSession(caller.sessionId);
          expect(bridge.sessionCount).toBe(1);
          expect(callerGuard).toThrow(MODE_CHANGED);
        }
        modeGate.resolve();
        await changePromise;
        expect(callerGuard).toThrow(MODE_CHANGED);
        if (when === 'after') {
          await bridge.detachClient(caller.sessionId, resumed.clientId);
          expect(bridge.sessionCount).toBe(0);
          expect(callerGuard).toThrow(MODE_CHANGED);
        }
      } finally {
        modeGate.resolve();
        await bridge.shutdown();
      }
    },
  );

  it('invalidates evicted callers only for settings reloads, with or without a live channel', async () => {
    let nextId = 1;
    const entered = deferred();
    const gate = deferred<Record<string, unknown>>();
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({
            sessionId: `ws-reload-${nextId++}`,
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: (method, params) => {
            if (
              method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
              !params['generatedUiOnly']
            ) {
              entered.resolve();
              return gate.promise;
            }
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(sibling.sessionId).not.toBe(caller.sessionId);
      expect(bridge.sessionCount).toBe(2);
      const guardWhileLiveSibling = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );

      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(1);

      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: WS_A, generatedUiOnly: true },
      );
      expect(() => guardWhileLiveSibling()).not.toThrow();

      const captureSibling = () =>
        bridge.captureSessionApprovalModeGuard(sibling.sessionId, {
          allowIdleEviction: true,
        });
      const pending = bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: WS_A },
      );
      await entered.promise;
      expect(captureSibling).toThrow(MODE_CHANGED);
      gate.resolve({});
      await pending;
      expect(guardWhileLiveSibling).toThrow(MODE_CHANGED);

      const guardWithZeroChannels = captureSibling();
      await bridge.detachClient(sibling.sessionId, sibling.clientId);
      expect(bridge.sessionCount).toBe(0);
      const { workspaceReload, workspaceSessionWorkflow } =
        SERVE_CONTROL_EXT_METHODS;
      for (const [method, params] of [
        [workspaceReload, { cwd: WS_A, modelPreferencesOnly: true }],
        [workspaceReload, { cwd: WS_A, generatedUiOnly: true }],
        [workspaceSessionWorkflow, { cwd: WS_A }],
      ] as const) {
        await expect(
          bridge.invokeWorkspaceCommand(method, params),
        ).rejects.toThrow(SessionNotFoundError);
        expect(guardWithZeroChannels).not.toThrow();
      }
      await expect(
        bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A },
        ),
      ).rejects.toThrow(SessionNotFoundError);
      expect(() => guardWithZeroChannels()).toThrow(MODE_CHANGED);
    } finally {
      gate.resolve({});
      await bridge.shutdown();
    }
  });

  it('invalidates queued work when a mode switch times out before eviction', async () => {
    const entered = deferred();
    const gate = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          entered.resolve();
          return gate.promise;
        }
        return { closed: true };
      },
    });
    const bridge = makeBridge({
      initializeTimeoutMs: 1000,
      channelFactory: async () => handle.channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
        allowIdleEviction: true,
      });
      vi.useFakeTimers();
      await Promise.all([
        expect(
          bridge.setSessionApprovalMode(sessionId, ApprovalMode.DEFAULT, {
            persist: false,
          }),
        ).rejects.toThrow(/timed out/i),
        entered.promise.then(() => vi.advanceTimersByTimeAsync(1000)),
      ]);
      vi.useRealTimers();
      gate.resolve({ previous: 'yolo', current: 'default' });
      await tick();
      await bridge.closeSession(sessionId);
      expect(bridge.sessionCount).toBe(0);
      expect(guard).toThrow(MODE_CHANGED);
    } finally {
      gate.resolve({});
      vi.useRealTimers();
      await bridge.shutdown();
    }
  });

  it('keeps the guard when a mode switch is atomically refused by the agent', async () => {
    const handle = makeChannel({
      newSessionImpl: () => ({
        sessionId: 'refused-mode-switch',
        modes: makeModes(ApprovalMode.YOLO),
      }),
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          throw new RequestError(-32003, 'untrusted folder', {
            errorKind: 'trust_gate',
          });
        }
        return { closed: true };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
        allowIdleEviction: true,
      });
      await expect(
        bridge.setSessionApprovalMode(sessionId, ApprovalMode.PLAN, {
          persist: false,
        }),
      ).rejects.toThrow('untrusted folder');
      expect(guard).not.toThrow();
      expect(() => guard({ mode: ApprovalMode.YOLO })).not.toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it.each([-32602, -32603])(
    'treats RequestError code %i as uncertain, not an atomic refusal',
    async (code) => {
      let internalMode: ApprovalMode = ApprovalMode.YOLO;
      const handle = makeChannel({
        newSessionImpl: () => ({
          sessionId: 'internal-err-switch',
          modes: makeModes(ApprovalMode.YOLO),
        }),
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
            internalMode = ApprovalMode.DEFAULT;
            throw new RequestError(code, 'post-write failure');
          }
          if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
            return {
              canAcceptBackgroundNotifications: true,
              state: { modes: makeModes(internalMode) },
            };
          }
          return { closed: true };
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const { sessionId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
          allowIdleEviction: true,
        });
        await expect(
          bridge.setSessionApprovalMode(sessionId, ApprovalMode.DEFAULT, {
            persist: false,
          }),
        ).rejects.toThrow(/post-write failure|Internal error/);
        expect(guard).toThrow(MODE_CHANGED);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('blocks late-switch gaps after a mode switch timeout until late reconcile settles', async () => {
    let childMode: ApprovalMode = ApprovalMode.YOLO;
    const rpcStarted = deferred();
    const applyGate = deferred<void>();
    const bridge = makeBridge({
      initializeTimeoutMs: 1000,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({
            sessionId: 'late-switch-after-timeout',
            modes: makeModes(childMode),
          }),
          extMethodImpl: async (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
              rpcStarted.resolve();
              await applyGate.promise;
              const previous = childMode;
              childMode = params['mode'] as ApprovalMode;
              return { previous, current: childMode };
            }
            if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
              return {
                canAcceptBackgroundNotifications: true,
                state: { modes: makeModes(childMode) },
              };
            }
            return { closed: true };
          },
        }).channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const oldGuard = bridge.captureSessionApprovalModeGuard(sessionId, {
        allowIdleEviction: true,
      });
      vi.useFakeTimers();
      await Promise.all([
        expect(
          bridge.setSessionApprovalMode(sessionId, ApprovalMode.DEFAULT, {
            persist: false,
          }),
        ).rejects.toThrow(/timed out/i),
        rpcStarted.promise.then(() => vi.advanceTimersByTimeAsync(1000)),
      ]);
      vi.useRealTimers();

      // Public timeout already happened, but the child has not applied yet.
      expect(childMode).toBe(ApprovalMode.YOLO);
      expect(oldGuard).toThrow(MODE_CHANGED);
      expect(() =>
        bridge.captureSessionApprovalModeGuard(sessionId, {
          allowIdleEviction: true,
        }),
      ).toThrow(MODE_CHANGED);

      // Late switch lands silently in the child; bridge reconciles before unblocking.
      applyGate.resolve();
      let postLateGuard:
        | ReturnType<typeof bridge.captureSessionApprovalModeGuard>
        | undefined;
      await vi.waitFor(
        () => {
          const candidate = bridge.captureSessionApprovalModeGuard(sessionId, {
            allowIdleEviction: true,
          });
          candidate({ mode: ApprovalMode.DEFAULT });
          postLateGuard = candidate;
        },
        { timeout: 3000, interval: 10 },
      );
      expect(postLateGuard!).toBeDefined();
      expect(postLateGuard!).not.toThrow();
      expect(oldGuard).toThrow(MODE_CHANGED);
    } finally {
      applyGate.resolve();
      vi.useRealTimers();
      await bridge.shutdown();
    }
  });

  it('keeps observed-mode history when a resume response omits modes', async () => {
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({ protocolVersion: 1 }),
          newSessionImpl: () => ({
            sessionId: 'omit-modes-resume',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          // load/resume response omits `modes` entirely.
          resumeSessionImpl: () => ({}),
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const queuedGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );
      expect(() => queuedGuard({ mode: ApprovalMode.YOLO })).not.toThrow();

      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);
      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(bridge.sessionCount).toBe(1);
      expect(queuedGuard).not.toThrow();

      const postReloadGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );
      expect(() => postReloadGuard({ mode: ApprovalMode.YOLO })).not.toThrow();
      expect(queuedGuard).not.toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects queued guards when a resume response reports an unknown mode id', async () => {
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'unknown-mode-resume',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes('custom-experimental-mode' as ApprovalMode),
          }),
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(caller.sessionId, {
        allowIdleEviction: true,
      });
      expect(() => guard({ mode: ApprovalMode.YOLO })).not.toThrow();
      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);
      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(guard).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });

  it('terminates guards when a partially registered restore is abandoned', async () => {
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 4,
      sessionPromptSettledCloseGraceMs: 60_000,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'abandoned-restore-session',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose)
              return { closed: true };
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode)
              throw new Error('attach approval mode refused');
            return {};
          },
        }).channel,
    });
    try {
      const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(spawned.sessionId, {
        allowIdleEviction: true,
      });
      expect(guard).not.toThrow();
      await bridge.closeSession(spawned.sessionId);

      await expect(
        bridge.resumeSession({
          sessionId: spawned.sessionId,
          workspaceCwd: WS_A,
          approvalMode: ApprovalMode.DEFAULT,
        }),
      ).rejects.toThrow();
      expect(guard).toThrow(SessionNotFoundError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('invalidates prior guards immediately when resume specifies an approvalMode override', async () => {
    const modeSwitchGate = deferred<void>();
    const modeSwitchEntered = deferred<void>();
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'resume-mode-override',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
              modeSwitchEntered.resolve();
              await modeSwitchGate.promise;
              return { previous: 'yolo', current: 'default' };
            }
            return { closed: true };
          },
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(caller.sessionId, {
        allowIdleEviction: true,
      });
      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(guard).not.toThrow();

      const resuming = bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
        approvalMode: ApprovalMode.DEFAULT,
      });
      // Probe at the earliest instant the restored entry re-enters byId.
      let sawEntryBeforeSwitch = false;
      for (let i = 0; i < 50; i++) {
        await Promise.resolve();
        if (bridge.sessionCount === 1) {
          sawEntryBeforeSwitch = true;
          expect(guard).toThrow(MODE_CHANGED);
          break;
        }
      }
      expect(sawEntryBeforeSwitch).toBe(true);
      modeSwitchGate.resolve();
      await resuming;
      await modeSwitchEntered.promise;
      expect(guard).toThrow(MODE_CHANGED);
    } finally {
      modeSwitchGate.resolve();
      await bridge.shutdown();
    }
  });

  it('requires the original live entry on the first observed check after reload', async () => {
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({ protocolVersion: 1 }),
          newSessionImpl: () => ({
            sessionId: 'live-entry-identity',
            modes: makeModes(ApprovalMode.YOLO),
          }),
          resumeSessionImpl: () => ({
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guard = bridge.captureSessionApprovalModeGuard(caller.sessionId, {
        allowIdleEviction: true,
      });
      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);
      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(bridge.sessionCount).toBe(1);
      expect(guard).not.toThrow();
      expect(() => guard({ mode: ApprovalMode.YOLO })).toThrow(MODE_CHANGED);
      expect(guard).not.toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it.each(['reject', 'timeout'] as const)(
    'invalidates prior guards when an online workspace reload %s',
    async (failureMode) => {
      const reloadEntered = deferred();
      const neverSettles = new Promise<Record<string, unknown>>(() => {});
      const handle = makeChannel({
        newSessionImpl: () => ({
          sessionId: 'online-reload-guard',
          modes: makeModes(ApprovalMode.YOLO),
        }),
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
            reloadEntered.resolve();
            if (failureMode === 'timeout') return neverSettles;
            return Promise.reject(new Error('online reload failed'));
          }
          return { closed: true };
        },
      });
      const bridge = makeBridge({
        initializeTimeoutMs: 1000,
        channelFactory: async () => handle.channel,
      });
      try {
        const { sessionId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
          allowIdleEviction: true,
        });
        vi.useFakeTimers();
        await Promise.all([
          expect(
            bridge.invokeWorkspaceCommand(
              SERVE_CONTROL_EXT_METHODS.workspaceReload,
              { cwd: WS_A },
            ),
          ).rejects.toThrow(
            failureMode === 'timeout' ? /timed out/i : /Internal error/,
          ),
          reloadEntered.promise.then(async () => {
            if (failureMode === 'timeout')
              await vi.advanceTimersByTimeAsync(1000);
          }),
        ]);
        vi.useRealTimers();
        expect(guard).toThrow(MODE_CHANGED);
        const fresh = () =>
          bridge.captureSessionApprovalModeGuard(sessionId, {
            allowIdleEviction: true,
          });
        if (failureMode === 'reject') expect(fresh).not.toThrow();
        else expect(fresh).toThrow(MODE_CHANGED);
      } finally {
        vi.useRealTimers();
        await bridge.shutdown();
      }
    },
  );

  it('fences retirement guards before fence-sync retry even while the session stays live', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guard-fence-sync-'));
    const sessionId = randomUUID();
    const v = ACTIVE_WORK_HEARTBEAT_VERSION;
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: 1,
        _meta: {
          [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1,
          [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
            v,
            intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
            categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
          },
        },
      }),
      newSessionImpl: () => ({ sessionId }),
      extMethodImpl: () => ({ closed: true }),
    });
    const bridge = makeBridge({
      boundWorkspace: root,
      artifactSnapshotRuntimeBaseDir: root,
      channelFactory: async () => handle.channel,
    });
    const syncSpy = vi.spyOn(
      SessionRetirementLedger.prototype as unknown as {
        syncDirectory(dir: string): void;
      },
      'syncDirectory',
    );
    try {
      await bridge.spawnOrAttach({ workspaceCwd: root });
      const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
        allowIdleEviction: true,
      });
      await handle.agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        { v, seq: 1, sessions: [{ sessionId, holds: [] }] },
      );
      await tick();
      expect(guard).not.toThrow();

      syncSpy.mockImplementationOnce(() => {
        throw new Error('simulated fence fsync failure');
      });
      const result = await bridge.retireSessionIfIdle!({
        sessionId,
        operationId: randomUUID(),
        eventEpoch: bridge.getSessionEventEpoch(sessionId),
      });
      expect(result).toMatchObject({
        state: 'retiring',
        awaitingFenceSync: true,
      });
      expect(bridge.sessionCount).toBe(1);
      expect(
        handle.agent.extMethodCalls.filter(
          (call) => call.method === SERVE_CONTROL_EXT_METHODS.sessionClose,
        ),
      ).toHaveLength(0);
      expect(guard).toThrow(SessionNotFoundError);
      syncSpy.mockRestore();
    } finally {
      syncSpy.mockRestore();
      await bridge.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['already closing', 'close timed out'])(
    'invalidates the guard on channel kill: %s',
    async (scenario) => {
      const entered = deferred();
      const gate = deferred<Record<string, unknown>>();
      const handle = makeChannel({
        extMethodImpl: (method) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
          entered.resolve();
          return gate.promise;
        },
      });
      const bridge = makeBridge({
        initializeTimeoutMs: 1000,
        channelFactory: async () => handle.channel,
      });
      try {
        const { sessionId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const guard = bridge.captureSessionApprovalModeGuard(sessionId, {
          allowIdleEviction: true,
        });
        vi.useFakeTimers();
        if (scenario === 'already closing') {
          await Promise.all([
            expect(bridge.closeSession(sessionId)).rejects.toThrow(
              /connection closed/i,
            ),
            entered.promise.then(async () => {
              expect(await bridge.killSession(sessionId)).toBe(true);
            }),
          ]);
        } else {
          const killing = bridge.killSession(sessionId);
          await entered.promise;
          await vi.advanceTimersByTimeAsync(1000);
          expect(await killing).toBe(true);
        }
        expect(handle.killed).toBe(true);
        expect(guard).toThrow(SessionNotFoundError);
      } finally {
        vi.useRealTimers();
        gate.resolve({ closed: true });
        await bridge.shutdown();
      }
    },
  );

  it('rejects deleted, force-killed, and shutting-down callers', async () => {
    let nextId = 1;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({
            sessionId: `term-${nextId++}`,
            modes: makeModes(ApprovalMode.YOLO),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      // Live deletion.
      const liveDeleted = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const liveDeletedGuard = bridge.captureSessionApprovalModeGuard(
        liveDeleted.sessionId,
        { allowIdleEviction: true },
      );
      await bridge.closeSession(liveDeleted.sessionId, undefined, {
        forDeletion: true,
      });
      expect(() => liveDeletedGuard()).toThrow(SessionNotFoundError);

      // Evicted, then deleted via forDeletion close probe.
      const evictedDeleted = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const evictedDeletedGuard = bridge.captureSessionApprovalModeGuard(
        evictedDeleted.sessionId,
        { allowIdleEviction: true },
      );
      await bridge.detachClient(
        evictedDeleted.sessionId,
        evictedDeleted.clientId,
      );
      expect(bridge.sessionCount).toBe(0);
      expect(() => evictedDeletedGuard()).not.toThrow();
      await expect(
        bridge.closeSession(evictedDeleted.sessionId, undefined, {
          forDeletion: true,
        }),
      ).rejects.toThrow(SessionNotFoundError);
      expect(() => evictedDeletedGuard()).toThrow(SessionNotFoundError);

      // Force-killed caller.
      const killed = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const killedGuard = bridge.captureSessionApprovalModeGuard(
        killed.sessionId,
        { allowIdleEviction: true },
      );
      await bridge.killSession(killed.sessionId);
      expect(() => killedGuard()).toThrow(SessionNotFoundError);

      // Shutdown fails closed.
      const survivor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const survivorGuard = bridge.captureSessionApprovalModeGuard(
        survivor.sessionId,
        { allowIdleEviction: true },
      );
      await bridge.shutdown();
      expect(() => survivorGuard()).toThrow(WorkspaceDrainingError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('fails closed when a channel crashes mid approval-mode roundtrip', async () => {
    const roundtripEntered = deferred<void>();
    const neverResolves = new Promise<Record<string, unknown>>(() => {});
    let activeChannel: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () => {
        activeChannel = makeChannel({
          newSessionImpl: () => ({
            sessionId: 'crash-mid-mode',
            modes: makeModes(ApprovalMode.DEFAULT),
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
              roundtripEntered.resolve();
              return neverResolves;
            }
            return {};
          },
        });
        return activeChannel.channel;
      },
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const callerGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );

      await Promise.all([
        expect(
          bridge.setSessionApprovalMode(caller.sessionId, ApprovalMode.YOLO, {
            persist: false,
          }),
        ).rejects.toThrow(/closed/i),
        roundtripEntered.promise.then(() => activeChannel!.channel.kill()),
      ]);

      expect(callerGuard).toThrow(SessionNotFoundError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects when an evicted plan-mode caller restores with a different planExecutionMode', async () => {
    let planExecutionMode: ApprovalMode = ApprovalMode.DEFAULT;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          initializeImpl: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'fake', version: '0' },
            authMethods: [],
            agentCapabilities: { loadSession: true },
          }),
          newSessionImpl: () => ({
            sessionId: 'caller-plan-exec',
            modes: {
              ...makeModes(ApprovalMode.PLAN),
              _meta: { planExecutionMode },
            },
          }),
          resumeSessionImpl: () => ({
            modes: {
              ...makeModes(ApprovalMode.PLAN),
              _meta: { planExecutionMode },
            },
          }),
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              return { closed: true };
            }
            return {};
          },
        }).channel,
    });
    try {
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const callerGuard = bridge.captureSessionApprovalModeGuard(
        caller.sessionId,
        { allowIdleEviction: true },
      );

      await bridge.detachClient(caller.sessionId, caller.clientId);
      expect(bridge.sessionCount).toBe(0);

      planExecutionMode = ApprovalMode.YOLO;
      const resumed = await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(() => callerGuard()).toThrow(MODE_CHANGED);
      await bridge.detachClient(caller.sessionId, resumed.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(callerGuard).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });
});
