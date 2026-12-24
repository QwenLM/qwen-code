/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';

const workspace = '/workspace/project';
const target = {
  channelName: 'dingtalk',
  type: 'user' as const,
  id: 'user-1',
};
const otherTarget = {
  channelName: 'feishu',
  type: 'chat' as const,
  id: 'group-1',
};
const scheduledBatch = {
  sessionId: 'session-1',
  deliveryId: 'task-1:2000',
  source: 'scheduled' as const,
  taskId: 'task-1',
  firedAt: 2_000,
  targets: [target, otherTarget],
};

describe('ChannelDeliveryAuthorizationStore', () => {
  it('accepts an authorized prompt target exactly once', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.authorizePrompt(workspace, {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      target,
    });

    const delivery = {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      source: 'prompt' as const,
      promptId: 'prompt-1',
      target,
    };
    expect(store.consume(workspace, delivery)).toBe(true);
    expect(store.consume(workspace, delivery)).toBe(false);
  });

  it('rejects an unregistered prompt and preserves authorization after a target mismatch', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    const base = {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      source: 'prompt' as const,
      promptId: 'prompt-1',
    };
    expect(store.consume(workspace, { ...base, target })).toBe(false);

    store.authorizePrompt(workspace, {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      target,
    });
    expect(
      store.consume(workspace, {
        ...base,
        target: { ...target, id: 'user-2' },
      }),
    ).toBe(false);
    expect(store.consume(workspace, { ...base, target })).toBe(true);
  });

  it('accepts monotonic recurring fires and rejects replay or target changes', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: true,
      lastFiredAt: 1_000,
    });

    const fire = {
      sessionId: 'session-1',
      deliveryId: 'task-1:2000',
      source: 'scheduled' as const,
      taskId: 'task-1',
      firedAt: 2_000,
      target,
    };
    expect(store.consume(workspace, fire)).toBe(true);
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: true,
      lastFiredAt: 1_000,
    });
    expect(store.consume(workspace, fire)).toBe(false);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
        target: { ...target, id: 'user-2' },
      }),
    ).toBe(false);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
      }),
    ).toBe(true);
  });

  it('consumes a one-shot scheduled authorization once', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: false,
      lastFiredAt: 1_000,
    });

    const fire = {
      sessionId: 'session-1',
      deliveryId: 'task-1:2000',
      source: 'scheduled' as const,
      taskId: 'task-1',
      firedAt: 2_000,
      target,
    };
    expect(store.consume(workspace, fire)).toBe(true);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
      }),
    ).toBe(false);
  });

  it('consumes a recurring batch once only for the exact target set and scope', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    const { sessionId, taskId, targets } = scheduledBatch;
    store.registerScheduledTask(workspace, {
      sessionId,
      taskId,
      targets,
      recurring: true,
      lastFiredAt: 1_000,
    });

    expect(store.consume('/different-workspace', scheduledBatch)).toBe(false);
    expect(
      store.consume(workspace, {
        ...scheduledBatch,
        sessionId: 'other-session',
      }),
    ).toBe(false);
    for (const unexpectedTargets of [
      [],
      [target],
      [target, target],
      [target, { ...otherTarget, type: 'user' as const }],
      [target, { ...otherTarget, id: `${otherTarget.id} ` }],
    ]) {
      expect(
        store.consume(workspace, {
          ...scheduledBatch,
          targets: unexpectedTargets,
        }),
      ).toBe(false);
    }
    expect(
      store.consume(workspace, {
        ...scheduledBatch,
        targets: [otherTarget, target],
      }),
    ).toBe(true);
    expect(store.consume(workspace, scheduledBatch)).toBe(false);
    expect(
      store.consume(workspace, {
        ...scheduledBatch,
        firedAt: 3_000,
        deliveryId: 'task-1:3000',
      }),
    ).toBe(true);
  });

  it('replaces all targets on edit, preserving the run watermark', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    const { sessionId, taskId, targets } = scheduledBatch;
    store.registerScheduledTask(workspace, {
      sessionId,
      taskId,
      targets,
      recurring: true,
    });
    expect(store.consume(workspace, scheduledBatch)).toBe(true);

    const editedTargets = [target, { ...otherTarget, id: 'group-2' }];
    store.registerScheduledTask(workspace, {
      sessionId,
      taskId,
      targets: editedTargets,
      recurring: true,
    });
    expect(
      store.consume(workspace, { ...scheduledBatch, targets: editedTargets }),
    ).toBe(false);
    const nextBatch = {
      ...scheduledBatch,
      firedAt: 3_000,
      deliveryId: 'task-1:3000',
    };
    expect(store.consume(workspace, nextBatch)).toBe(false);
    expect(
      store.consume(workspace, { ...nextBatch, targets: editedTargets }),
    ).toBe(true);

    store.revokeScheduledTask(workspace, sessionId, taskId);
    expect(
      store.consume(workspace, {
        ...nextBatch,
        targets: editedTargets,
        firedAt: 4_000,
        deliveryId: 'task-1:4000',
      }),
    ).toBe(false);
  });

  it('consumes a one-shot batch for every target together', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      sessionId: scheduledBatch.sessionId,
      taskId: scheduledBatch.taskId,
      targets: scheduledBatch.targets,
      recurring: false,
    });
    expect(store.consume(workspace, scheduledBatch)).toBe(true);
    expect(
      store.consume(workspace, {
        ...scheduledBatch,
        firedAt: 3_000,
        deliveryId: 'task-1:3000',
      }),
    ).toBe(false);
  });

  describe('a run that owes a final message', () => {
    const interim = {
      sessionId: 'session-1',
      deliveryId: 'task-1:2000',
      source: 'scheduled' as const,
      taskId: 'task-1',
      firedAt: 2_000,
      target,
      stage: 'interim' as const,
    };
    const final = {
      ...interim,
      deliveryId: 'task-1:2000:final',
      stage: 'final' as const,
    };
    const setup = (recurring: boolean) => {
      const store = new ChannelDeliveryAuthorizationStore();
      const register = (to = target) =>
        store.registerScheduledTask(workspace, {
          sessionId: 'session-1',
          taskId: 'task-1',
          target: to,
          recurring,
          lastFiredAt: 1_000,
        });
      register();
      return { store, register };
    };

    it.each([true, false])(
      'accepts it once after the interim (recurring: %s)',
      (recurring) => {
        const { store } = setup(recurring);
        expect(store.consume(workspace, final)).toBe(false);
        expect(store.consume(workspace, interim)).toBe(true);
        expect(store.consume(workspace, interim)).toBe(false);
        expect(store.consume(workspace, final)).toBe(true);
        expect(store.consume(workspace, final)).toBe(false);
      },
    );

    it('refuses it after a delivery that announced no more', () => {
      const { store } = setup(true);
      const { stage: _stage, ...only } = interim;
      expect(store.consume(workspace, only)).toBe(true);
      expect(store.consume(workspace, final)).toBe(false);
    });

    it('accepts it after a later fire was delivered', () => {
      const { store } = setup(true);
      expect(store.consume(workspace, interim)).toBe(true);
      expect(
        store.consume(workspace, {
          ...interim,
          deliveryId: 'task-1:3000',
          firedAt: 3_000,
        }),
      ).toBe(true);
      expect(store.consume(workspace, final)).toBe(true);
    });

    it('refuses another id, target, session or workspace', () => {
      const { store } = setup(true);
      expect(store.consume(workspace, interim)).toBe(true);
      expect(
        store.consume(workspace, { ...final, deliveryId: 'task-1:2000' }),
      ).toBe(false);
      expect(store.consume(workspace, { ...final, target: otherTarget })).toBe(
        false,
      );
      expect(
        store.consume(workspace, { ...final, sessionId: 'session-2' }),
      ).toBe(false);
      expect(store.consume('/workspace/other', final)).toBe(false);
      expect(store.consume(workspace, final)).toBe(true);
    });

    it.each(['before edit', 'after edit', 'consumed one-shot'])(
      'does not restore old targets after a replacement one-shot fires (%s)',
      (order) => {
        const { store } = setup(order !== 'consumed one-shot');
        if (order === 'after edit') {
          store.registerScheduledTask(workspace, {
            sessionId: interim.sessionId,
            taskId: interim.taskId,
            recurring: false,
            target,
            lastFiredAt: interim.firedAt,
          });
        }
        expect(store.consume(workspace, interim)).toBe(true);
        if (order === 'after edit') {
          expect(
            store.hasScheduledTask(
              workspace,
              interim.sessionId,
              interim.taskId,
            ),
          ).toBe(true);
        }
        store.registerScheduledTask(workspace, {
          sessionId: interim.sessionId,
          taskId: interim.taskId,
          recurring: false,
          target: otherTarget,
        });
        expect(
          store.consume(workspace, {
            ...interim,
            deliveryId: 'task-1:3000',
            firedAt: 3_000,
            target: otherTarget,
          }),
        ).toBe(true);
        expect(store.consume(workspace, final)).toBe(false);
        expect(
          store.consume(workspace, {
            ...final,
            deliveryId: 'task-1:3000:final',
            firedAt: 3_000,
            target: otherTarget,
          }),
        ).toBe(true);
      },
    );

    it('refuses it after delivery is turned off or moved elsewhere', () => {
      const off = setup(true);
      expect(off.store.consume(workspace, interim)).toBe(true);
      off.store.revokeScheduledTask(workspace, 'session-1', 'task-1');
      expect(off.store.consume(workspace, final)).toBe(false);

      const moved = setup(true);
      expect(moved.store.consume(workspace, interim)).toBe(true);
      moved.register(otherTarget as unknown as typeof target);
      expect(moved.store.consume(workspace, final)).toBe(false);
    });
  });
});
