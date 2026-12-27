/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  WorkspaceDrainingError,
} from '../bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';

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

describe('captureSessionApprovalModeGuard with allowIdleEviction', () => {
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

  it('rejects in-flight and completed mode changes on a reloaded caller, even after re-eviction', async () => {
    let persistedMode = ApprovalMode.DEFAULT;
    let modeGate = deferred<Record<string, unknown>>();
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
            sessionId: 'caller-reloaded-change',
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

      modeGate = deferred();
      const changePromise = bridge.setSessionApprovalMode(
        caller.sessionId,
        ApprovalMode.YOLO,
        { persist: false },
      );
      await Promise.resolve();
      expect(() => callerGuard()).toThrow(MODE_CHANGED);

      modeGate.resolve({});
      await changePromise;
      expect(() => callerGuard()).toThrow(MODE_CHANGED);

      await bridge.detachClient(caller.sessionId, resumed.clientId);
      expect(bridge.sessionCount).toBe(0);
      expect(() => callerGuard()).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects evicted caller guards on workspace settings reload (with or without a live channel) and ignores generatedUiOnly', async () => {
    let nextId = 1;
    const bridge = makeBridge({
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({
            sessionId: `ws-reload-${nextId++}`,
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
      const caller = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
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

      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: WS_A },
      );
      expect(() => guardWhileLiveSibling()).toThrow(MODE_CHANGED);

      // Zero live channels: caller is evicted and workspaceReload fails closed.
      const caller2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const guardWithZeroChannels = bridge.captureSessionApprovalModeGuard(
        caller2.sessionId,
        { allowIdleEviction: true },
      );
      await bridge.detachClient(sibling.sessionId, sibling.clientId);
      await bridge.detachClient(caller2.sessionId, caller2.clientId);
      expect(bridge.sessionCount).toBe(0);
      await expect(
        bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A },
        ),
      ).rejects.toThrow(SessionNotFoundError);
      expect(() => guardWithZeroChannels()).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });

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

      const pendingChange = bridge
        .setSessionApprovalMode(caller.sessionId, ApprovalMode.YOLO, {
          persist: false,
        })
        .catch(() => {});
      await roundtripEntered.promise;
      await activeChannel!.channel.kill();
      await pendingChange;

      expect(() => callerGuard()).toThrow(MODE_CHANGED);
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
      await bridge.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: WS_A,
      });
      expect(() => callerGuard()).toThrow(MODE_CHANGED);
    } finally {
      await bridge.shutdown();
    }
  });
});
