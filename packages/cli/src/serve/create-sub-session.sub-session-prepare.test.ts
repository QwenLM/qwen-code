/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSubSessionPrepareCoordinator } from './sub-session-prepare.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import { SessionService } from '@qwen-code/qwen-code-core';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';

const { stderrLines, updateSessionOrganization } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({ updateSessionOrganization }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('opt-in pre-dispatch sub-session preparation (#19254)', () => {
  const WS = '/tmp/ws';

  beforeEach(() => {
    stderrLines.length = 0;
    updateSessionOrganization.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('takes the exact same zero-overhead dispatch path when host is unregistered', async () => {
    const fake = makeFakeBridge();
    const coordinator = createSubSessionPrepareCoordinator();
    const prepareSpy = vi.spyOn(coordinator, 'prepare');
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(() => 1),
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      boundWorkspace: WS,
      subSessionPrepare: coordinator,
    });

    const result = await launcher.launch({
      prompt: 'hello without prepare',
      completion: 'sent',
      callerSessionId: 'caller',
    });

    expect(result.sessionId).toBe('sub-1');
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(ownerBridge.publishSessionControlEvent).not.toHaveBeenCalled();
    expect(fake.prompts).toHaveLength(1);
    expect(fake.closes).toEqual([]);
  });

  it('never runs prepare for standalone or scheduled-task launches', async () => {
    const fake = makeFakeBridge({
      callerSourceTypes: { 'caller-standalone': 'standalone' },
    });
    const coordinator = createSubSessionPrepareCoordinator();
    coordinator.register(WS, 'caller-standalone');
    coordinator.register(WS, 'caller');
    const prepareSpy = vi.spyOn(coordinator, 'prepare');
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(() => 1),
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      boundWorkspace: WS,
      subSessionPrepare: coordinator,
      getStandaloneSessionService: () => ({
        resume: vi.fn(),
        continueSession: vi.fn(),
        createChildWithInitialPrompt: vi.fn(
          async (
            request: {
              sessionId: string;
              parentSessionId: string;
              promptId: string;
            },
            prompt: string,
          ) => ({
            session: {
              sessionId: request.sessionId,
              workspaceCwd: WS,
              attached: false,
              sourceType: 'standalone',
              sourcePersisted: true,
              parentSessionPersisted: true,
              modelApplied: false,
            },
            projectlessOutputDirectory: `${WS}/conversation-${request.sessionId}`,
            workingDirectory: { state: 'ready' as const },
            initialPrompt: {
              promptId: request.promptId,
              lastEventId: 0,
              turn: Promise.resolve({ stopReason: 'end_turn' as const }),
            },
            prompt,
          }),
        ),
      }),
    });

    await launcher.launch({
      prompt: 'standalone child',
      completion: 'sent',
      callerSessionId: 'caller-standalone',
    });
    expect(prepareSpy).not.toHaveBeenCalled();

    // Scheduled task launch also bypasses prepare even on a normal caller.
    await launcher.launch({
      prompt: 'scheduled child',
      completion: 'sent',
      callerSessionId: 'caller',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it('prepares before dispatch with the authoritative owner after reconnect', async () => {
    const fake = makeFakeBridge();
    const coordinator = createSubSessionPrepareCoordinator({
      requireActiveOwnerStream: true,
    });
    coordinator.register(WS, 'caller');
    coordinator.activeStreamConnect(WS, 'caller', 'client-before-reconnect');
    coordinator.handleClientDetached(WS, 'caller', 'client-before-reconnect');
    coordinator.activeStreamConnect(WS, 'caller', 'client-owner');
    const order: string[] = [];
    const origSendPrompt = fake.bridge.sendPrompt;
    const addSessionMcp = vi.fn(async () => {
      order.push('addSessionRuntimeMcpServer');
      return {
        name: 'host-browser',
        transport: 'stdio' as const,
        replaced: false,
        shadowedSettings: false,
        toolCount: 2,
        originatorClientId: 'client-owner',
      };
    });
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: (sid: string) =>
        sid === 'caller' ? 'client-owner' : undefined,
      addSessionRuntimeMcpServer: addSessionMcp,
      publishSessionControlEvent: vi.fn(
        (_sid: string, event: { type: string; data: unknown }) => {
          expect(event.type).toBe('sub_session_prepare');
          const data = event.data as {
            requestId: string;
            parentSessionId: string;
            childSessionId: string;
            workspaceCwd: string;
          };
          order.push(`prepare_event:${data.childSessionId}`);
          queueMicrotask(async () => {
            await ownerBridge.addSessionRuntimeMcpServer(
              data.childSessionId,
              'host-browser',
              { command: 'node' },
              'client-owner',
            );
            const ack = coordinator.acknowledge({
              workspaceCwd: WS,
              parentSessionId: data.parentSessionId,
              requestId: data.requestId,
              clientId: 'client-owner',
              action: 'ready',
            });
            expect(ack).toEqual({
              ok: true,
              acknowledged: true,
              action: 'ready',
            });
          });
          return 1;
        },
      ),
      sendPrompt: (...args: Parameters<typeof origSendPrompt>) => {
        order.push(`sendPrompt:${args[0]}`);
        return origSendPrompt(...args);
      },
    });

    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      boundWorkspace: WS,
      subSessionPrepare: coordinator,
    });

    const result = await launcher.launch({
      prompt: 'browse with host tool',
      completion: 'sent',
      callerSessionId: 'caller',
    });

    expect(result.sessionId).toBe('sub-1');
    expect(order).toEqual([
      'prepare_event:sub-1',
      'addSessionRuntimeMcpServer',
      'sendPrompt:sub-1',
    ]);
    expect(addSessionMcp).toHaveBeenCalledWith(
      'sub-1',
      'host-browser',
      { command: 'node' },
      'client-owner',
    );
  });

  it('fails closed and rolls back the child session without sending prompt on mid-prepare disconnect or timeout', async () => {
    const fake = makeFakeBridge();
    const coordinator = createSubSessionPrepareCoordinator();
    coordinator.register(WS, 'caller');
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: (sid: string) =>
        sid === 'caller' ? 'client-owner' : undefined,
      publishSessionControlEvent: vi.fn(() => {
        queueMicrotask(() => {
          coordinator.handleClientDetached(WS, 'caller', 'client-owner');
        });
        return 1;
      }),
    });

    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      boundWorkspace: WS,
      subSessionPrepare: coordinator,
    });

    await expect(
      launcher.launch({
        prompt: 'should not dispatch',
        completion: 'sent',
        callerSessionId: 'caller',
      }),
    ).rejects.toThrow(/detached during sub-session preparation/i);

    expect(fake.prompts).toHaveLength(0);
    expect(fake.closes).toContain('sub-1');

    // Also verify fail-closed timeout rollback.
    const fake2 = makeFakeBridge();
    const coordinator2 = createSubSessionPrepareCoordinator();
    coordinator2.register(WS, 'caller');
    const ownerBridge2 = Object.assign(fake2.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(() => 1),
    });
    const launcher2 = createSubSessionLauncher({
      getBridge: () => ownerBridge2,
      boundWorkspace: WS,
      subSessionPrepare: coordinator2,
      subSessionPrepareTimeoutMs: 25,
    });

    await expect(
      launcher2.launch({
        prompt: 'should time out',
        completion: 'sent',
        callerSessionId: 'caller',
      }),
    ).rejects.toThrow(/timed out/i);

    expect(fake2.prompts).toHaveLength(0);
    expect(fake2.closes).toContain('sub-1');
  });

  it('rolls back on host abort ack, skips prepare on reused follow-ups, and routes cross-workspace prepare to parentBridge (#19254 R3-4/R3-11/R3-15)', async () => {
    // 1) Host abort ack rolls back newly spawned child without dispatching prompt.
    const fakeAbort = makeFakeBridge();
    const coordAbort = createSubSessionPrepareCoordinator();
    coordAbort.register(WS, 'caller');
    const abortBridge = Object.assign(fakeAbort.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(
        (_sid: string, event: { data: { requestId: string } }) => {
          queueMicrotask(() => {
            coordAbort.acknowledge({
              workspaceCwd: WS,
              parentSessionId: 'caller',
              requestId: event.data.requestId,
              clientId: 'client-owner',
              action: 'abort',
              reason: 'mcp provisioning failed',
            });
          });
          return 1;
        },
      ),
    });
    const abortLauncher = createSubSessionLauncher({
      getBridge: () => abortBridge,
      boundWorkspace: WS,
      subSessionPrepare: coordAbort,
    });
    await expect(
      abortLauncher.launch({
        prompt: 'aborted child',
        completion: 'sent',
        callerSessionId: 'caller',
      }),
    ).rejects.toThrow(/mcp provisioning failed/i);
    expect(fakeAbort.prompts).toHaveLength(0);
    expect(fakeAbort.closes).toContain('sub-1');

    // 2) Cross-workspace launch resolves parent owner & publishes prepare on parentBridge.
    const WS_B = '/tmp/ws-secondary';
    const parentFake = makeFakeBridge({
      approvalModes: { caller: 'default' },
    });
    const childFake = makeFakeBridge({
      approvalModes: { 'sub-1': 'default' },
    });
    const crossCoord = createSubSessionPrepareCoordinator();
    crossCoord.register(WS, 'caller');
    const publishedOnParent: Array<Record<string, unknown>> = [];
    const parentBridge = Object.assign(parentFake.bridge, {
      getSessionOwnerClientId: (sid: string) =>
        sid === 'caller' ? 'parent-owner-1' : undefined,
      publishSessionControlEvent: vi.fn(
        (_sid: string, event: { data: Record<string, unknown> }) => {
          publishedOnParent.push(event.data);
          queueMicrotask(() => {
            crossCoord.acknowledge({
              workspaceCwd: WS,
              parentSessionId: 'caller',
              requestId: String(event.data['requestId']),
              clientId: 'parent-owner-1',
              action: 'ready',
            });
          });
          return 1;
        },
      ),
    });
    const childLauncher = createSubSessionLauncher({
      getBridge: () => childFake.bridge,
      boundWorkspace: WS_B,
      subSessionPrepare: crossCoord,
    });
    const parentLauncher = createSubSessionLauncher({
      getBridge: () => parentBridge,
      boundWorkspace: WS,
      subSessionPrepare: crossCoord,
      isTrusted: () => true,
      resolveWorkspace: (selector) =>
        selector === WS_B
          ? {
              kind: 'found',
              launcher: childLauncher,
              workspaceId: 'ws-b',
              workspaceCwd: WS_B,
              workspaceGeneration: 'gen-b',
              assertCurrent: () => {},
            }
          : {
              kind: 'refused',
              reason: 'missing',
              code: 'workspace_not_found',
            },
    });
    const crossRes = await parentLauncher.launch({
      prompt: 'cross workspace task',
      completion: 'sent',
      callerSessionId: 'caller',
      workspace: WS_B,
      workspaceGeneration: 'gen-b',
    });
    expect(crossRes.sessionId).toBe('sub-1');
    expect(publishedOnParent).toHaveLength(1);
    expect(publishedOnParent[0]).toMatchObject({
      parentSessionId: 'caller',
      childSessionId: 'sub-1',
      parentWorkspaceCwd: WS,
      workspaceCwd: WS_B,
    });

    // 3) Reused follow-up skips prepare even when caller is registered.
    const reuseFake = makeFakeBridge({
      resumable: ['sub-1'],
      approvalModes: { caller: 'default', 'sub-1': 'default' },
    });
    const reuseCoord = createSubSessionPrepareCoordinator();
    reuseCoord.register(WS, 'caller');
    const reusePublish = vi.fn(() => 1);
    const reuseBridge = Object.assign(reuseFake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: reusePublish,
    });
    const reuseLauncher = createSubSessionLauncher({
      getBridge: () => reuseBridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
      subSessionPrepare: reuseCoord,
    });
    // Seed an existing child owned by caller and follow it up.
    await reuseFake.bridge.spawnOrAttach({
      workspaceCwd: WS,
      sessionScope: 'thread',
      parentSessionId: 'caller',
    });
    const followUpRes = await reuseLauncher.launch({
      prompt: 'follow up',
      completion: 'sent',
      callerSessionId: 'caller',
      sessionId: 'sub-1',
    });
    expect(followUpRes.sessionId).toBe('sub-1');
    expect(reusePublish).not.toHaveBeenCalled();

    // R5-25: launcher.stop() aborts an in-flight prepare via stopAc.signal.
    const stopFake = makeFakeBridge();
    const stopCoord = createSubSessionPrepareCoordinator();
    stopCoord.register(WS, 'caller');
    let stopEventDispatched = false;
    const stopBridge = Object.assign(stopFake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(() => {
        stopEventDispatched = true;
        return 1;
      }),
    });
    const stopLauncher = createSubSessionLauncher({
      getBridge: () => stopBridge,
      boundWorkspace: WS,
      subSessionPrepare: stopCoord,
      subSessionPrepareTimeoutMs: 5_000,
    });
    const stopLaunchPromise = stopLauncher.launch({
      prompt: 'aborted by launcher stop',
      completion: 'sent',
      callerSessionId: 'caller',
    });
    await vi.waitFor(() => expect(stopEventDispatched).toBe(true));
    stopLauncher.stop();
    await expect(stopLaunchPromise).rejects.toMatchObject({
      code: 'prepare_aborted',
    });
  });

  it('re-runs prepare on cold-restored follow-up turns after child eviction (#19254 R10-2)', async () => {
    const chunkFor = (promptId: string, text: string): FakeEvent =>
      ({ ...chunk(text), promptId }) as FakeEvent;
    const childId = 'abcdef00-0000-4000-8000-00000000c01d';
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(childId);
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ parentSessionId: 'caller-cold' });

    const coord = createSubSessionPrepareCoordinator();
    coord.register(WS, 'caller-cold');
    const published: Array<{ childSessionId: string; requestId: string }> = [];
    const fake = makeFakeBridge({
      notLive: [childId],
      resumable: [childId],
      defaultMode: 'default',
      events: (pid) => [chunkFor(pid, 'cold restored turn'), turnComplete(pid)],
    });
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(
        (_sid: string, ev: { data: Record<string, unknown> }) => {
          published.push({
            childSessionId: ev.data['childSessionId'] as string,
            requestId: ev.data['requestId'] as string,
          });
          return 1;
        },
      ),
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
      subSessionPrepare: coord,
    });

    const followUpPromise = launcher.launch({
      prompt: 'follow up after eviction',
      completion: 'first-turn',
      callerSessionId: 'caller-cold',
      sessionId: childId,
    });

    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]!.childSessionId).toBe(childId);
    // Cold-restored follow-up must wait for prepare ack before dispatching prompt.
    expect(fake.prompts).toEqual([]);

    expect(
      coord.acknowledge({
        workspaceCwd: WS,
        parentSessionId: 'caller-cold',
        requestId: published[0]!.requestId,
        clientId: 'client-owner',
        action: 'ready',
      }),
    ).toEqual({ ok: true, acknowledged: true, action: 'ready' });

    const res = await followUpPromise;
    expect(res).toMatchObject({
      sessionId: childId,
      result: 'cold restored turn',
      stopReason: 'end_turn',
    });
    expect(fake.prompts).toHaveLength(1);
  });

  it('detaches reused client without sending prompt or deleting transcript if cold-restored prepare aborts (#19254 R10-2)', async () => {
    const childId = 'abcdef00-0000-4000-8000-00000000ab04';
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(childId);
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ parentSessionId: 'caller-cold-abort' });

    const coord = createSubSessionPrepareCoordinator();
    coord.register(WS, 'caller-cold-abort');
    const published: Array<{ requestId: string }> = [];
    const fake = makeFakeBridge({
      notLive: [childId],
      resumable: [childId],
      defaultMode: 'default',
      events: (pid) => [chunk('should not run'), turnComplete(pid)],
    });
    const ownerBridge = Object.assign(fake.bridge, {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(
        (_sid: string, ev: { data: Record<string, unknown> }) => {
          published.push({ requestId: ev.data['requestId'] as string });
          return 1;
        },
      ),
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => ownerBridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
      subSessionPrepare: coord,
    });

    const followUpPromise = launcher.launch({
      prompt: 'aborted cold follow-up',
      completion: 'first-turn',
      callerSessionId: 'caller-cold-abort',
      sessionId: childId,
    });

    await vi.waitFor(() => expect(published).toHaveLength(1));
    coord.acknowledge({
      workspaceCwd: WS,
      parentSessionId: 'caller-cold-abort',
      requestId: published[0]!.requestId,
      clientId: 'client-owner',
      action: 'abort',
      reason: 'user aborted prepare',
    });

    await expect(followUpPromise).rejects.toThrow(/user aborted prepare/i);
    expect(fake.prompts).toEqual([]);
    expect(fake.closes).toEqual([]);
    expect(fake.kills).toEqual([]);
    expect(fake.detaches.length).toBeGreaterThanOrEqual(1);
  });
});
