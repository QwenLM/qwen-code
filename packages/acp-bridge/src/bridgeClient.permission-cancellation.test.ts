/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { BridgeClient } from './bridgeClient.js';
import { MultiClientPermissionMediator } from './permission/permissionMediator.js';

describe('child permission cancellation', () => {
  it('resolves the addressed request only from the owning channel', async () => {
    const entry = {
      sessionId: 'session',
      activePromptId: 'prompt',
      events: { publish: vi.fn().mockReturnValue(true) },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    };
    const emit = vi.fn();
    const mediator = new MultiClientPermissionMediator('first-responder', {
      emit,
      audit: {
        recordRequested: () => {},
        recordVoted: () => {},
        recordForbidden: () => {},
        recordResolved: () => {},
        recordTimeout: () => {},
      },
      now: () => Date.now(),
      votersForSession: () => new Set<string>(),
    });
    const ownsSession = vi.fn(() => false);
    const args: ConstructorParameters<typeof BridgeClient> = [
      (() => entry) as never,
      () => undefined,
      mediator,
      0,
      Infinity,
    ];
    args[9] = ownsSession;
    const client = new BridgeClient(...args);
    const request = (childRequestId: string) =>
      client.requestPermission({
        sessionId: 'session',
        _meta: { [META_KEYS.childPermissionRequestId]: childRequestId },
        toolCall: {
          toolCallId: 'shared-tool-call-id',
          title: 'Run command',
          kind: 'execute',
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });

    const stoppedApproval = request('stopped');
    const liveApproval = request('live');
    expect(entry.pendingPermissionIds.size).toBe(2);
    const [stoppedRequestId, liveRequestId] = entry.pendingPermissionIds;
    const cancel = () =>
      client.extNotification(CHILD_NOTIFICATIONS.permissionCancelled, {
        sessionId: 'session',
        childRequestId: 'stopped',
      });

    await cancel();
    expect(emit).not.toHaveBeenCalled();
    ownsSession.mockReturnValue(true);
    await cancel();
    await expect(stoppedApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    await cancel();
    expect(emit).toHaveBeenCalledExactlyOnceWith('session', {
      type: 'permission_resolved',
      promptId: 'prompt',
      data: {
        requestId: stoppedRequestId,
        outcome: { outcome: 'cancelled' },
      },
    });
    expect([...entry.pendingPermissionIds]).toEqual([liveRequestId]);
    expect([...entry.pendingInteractions.keys()]).toEqual([liveRequestId]);

    mediator.vote({
      requestId: liveRequestId!,
      sessionId: 'session',
      clientId: undefined,
      optionId: 'allow',
      receivedAtMs: Date.now(),
      fromLoopback: true,
    });
    await expect(liveApproval).resolves.toMatchObject({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
  });
});
