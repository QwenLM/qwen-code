/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireManagedChannelLock,
  type ManagedChannelControlPlane,
  type ManagedInboundEvent,
} from '@qwen-code/channel-base';
import type { DwsImMessage } from './dws-client.js';
import { ManagedDwsAdapter } from './managed-dws-adapter.js';

function makeDirectMessage(id: string, content: string): DwsImMessage {
  return {
    type: 'user_im_message_receive_o2o_all',
    eventId: id,
    messageId: `msg-${id}`,
    conversationId: 'cid-1',
    content,
    senderId: 'ding-alice',
    senderName: 'Alice',
  };
}

describe('ManagedDwsAdapter concurrency and lock handoff', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'dws-concurrency-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'dws-concurrency-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function createHarness(plane: ManagedChannelControlPlane) {
    let push!: (msg: DwsImMessage) => void;
    let lockReleased = false;
    const adapter = new ManagedDwsAdapter({
      name: 'work',
      cwd,
      config: { type: 'dws', profile: 'corp-a', privatePolicy: 'open' },
      controlPlane: plane,
      pollLoop: false,
      deps: {
        createClient: () => ({
          assertCompatible: async () => {},
          assertAuthenticated: async () => ({
            profile: 'corp-a',
            selfSenderIds: ['ding-self'],
          }),
          subscribeToIm: async (_source, onMessage) => {
            push = (m) => {
              void onMessage(m);
            };
            let close!: () => void;
            const closed = new Promise<void>((r) => {
              close = r;
            });
            return { stop: () => close(), closed };
          },
        }),
        sendMessage: async () => {},
        lock: async (dir, onCompromised) => {
          const release = await acquireManagedChannelLock(dir, onCompromised);
          return async () => {
            lockReleased = true;
            await release();
          };
        },
        log: () => {},
      },
    });
    return {
      adapter,
      push: (m: DwsImMessage) => push(m),
      isLockReleased: () => lockReleased,
    };
  }

  it('coalesces overlapping manual tick() calls and holds the real lock until the in-flight inbound submit settles', async () => {
    const submitted: ManagedInboundEvent[] = [];
    let submitEntered!: () => void;
    const firstSubmitStarted = new Promise<void>((r) => {
      submitEntered = r;
    });
    let releaseFirstSubmit!: () => void;
    const firstSubmitGate = new Promise<void>((r) => {
      releaseFirstSubmit = r;
    });

    const planeA: ManagedChannelControlPlane = {
      destinationKey: 'cp|t1|work|a1|w1|.',
      register: async () => {},
      disconnect: async () => {},
      submitInbound: async (event) => {
        submitted.push(event);
        if (submitted.length === 1) {
          submitEntered();
          await firstSubmitGate;
        }
        return {
          inputId: `in-${submitted.length}`,
          sessionId: 'sess-1',
          replayed: false,
        };
      },
      claimDeliveries: async () => [],
      receipt: async () => ({ state: 'delivered' }),
    };

    const first = createHarness(planeA);
    await first.adapter.connect();
    first.push(makeDirectMessage('e-first', 'first payload'));

    // Start two overlapping manual tick() calls while the first submitInbound is blocked.
    const tick1 = first.adapter.tick();
    await firstSubmitStarted;
    const tick2 = first.adapter.tick();

    // Begin disconnecting while the first submit is still in flight.
    let disconnectDone = false;
    const closing = first.adapter.disconnect().then(() => {
      disconnectDone = true;
    });
    await new Promise((r) => setTimeout(r, 40));

    // Only one submitInbound may be dispatched, and the lock must NOT be released yet.
    expect(submitted).toHaveLength(1);
    expect(first.isLockReleased()).toBe(false);
    expect(disconnectDone).toBe(false);

    // A second instance attempting to acquire the real lock must still be blocked.
    const contenderPlane: ManagedChannelControlPlane = {
      destinationKey: 'cp|t1|work|a1|w1|.',
      register: async () => {},
      disconnect: async () => {},
      submitInbound: async () => ({
        inputId: 'in-x',
        sessionId: 'sess-x',
        replayed: false,
      }),
      claimDeliveries: async () => [],
      receipt: async () => ({ state: 'delivered' }),
    };
    const contender = createHarness(contenderPlane);
    await expect(contender.adapter.connect()).rejects.toThrow(
      /owned by another process/,
    );

    // Release the first submit -> tick1, tick2, and disconnect() all settle cleanly.
    releaseFirstSubmit();
    await Promise.all([tick1, tick2, closing]);
    expect(submitted).toHaveLength(1);
    expect(first.isLockReleased()).toBe(true);

    // Next instance acquires the real lock, stages a new pending message, and preserves it on disk.
    const nextAdmitted: ManagedInboundEvent[] = [];
    const planeB: ManagedChannelControlPlane = {
      destinationKey: 'cp|t1|work|a1|w1|.',
      register: async () => {},
      disconnect: async () => {},
      submitInbound: async (event) => {
        nextAdmitted.push(event);
        return { inputId: 'in-b', sessionId: 'sess-b', replayed: false };
      },
      claimDeliveries: async () => [],
      receipt: async () => ({ state: 'delivered' }),
    };
    const second = createHarness(planeB);
    await second.adapter.connect();
    second.push(makeDirectMessage('e-next', 'next payload'));
    const persisted = JSON.parse(
      readFileSync(second.adapter.stateFile!, 'utf8'),
    );
    expect(
      persisted.pending.map((p: { eventId: string }) => p.eventId),
    ).toEqual(['dws:e-next']);
    await second.adapter.disconnect();

    // Restarting recovers e-next intact.
    const third = createHarness(planeB);
    await third.adapter.connect();
    await third.adapter.tick();
    expect(nextAdmitted.map((e) => e.platformEventId)).toEqual(['dws:e-next']);
    await third.adapter.disconnect();
  });

  it('keeps the lock held until an in-flight controlPlane.disconnect() completes when disconnect() is called concurrently', async () => {
    let disconnectCalls = 0;
    let disconnectEntered!: () => void;
    const disconnectStarted = new Promise<void>((r) => {
      disconnectEntered = r;
    });
    let releaseDisconnect!: () => void;
    const disconnectGate = new Promise<void>((r) => {
      releaseDisconnect = r;
    });

    const plane: ManagedChannelControlPlane = {
      destinationKey: 'cp|t1|work|a1|w1|.',
      register: async () => {},
      disconnect: async () => {
        disconnectCalls += 1;
        disconnectEntered();
        await disconnectGate;
      },
      submitInbound: async () => ({
        inputId: 'in-1',
        sessionId: 'sess-1',
        replayed: false,
      }),
      claimDeliveries: async () => [],
      receipt: async () => ({ state: 'delivered' }),
    };

    const h = createHarness(plane);
    await h.adapter.connect();
    const d1 = h.adapter.disconnect();
    await disconnectStarted;
    const d2 = h.adapter.disconnect();
    await new Promise((r) => setTimeout(r, 30));

    expect(disconnectCalls).toBe(1);
    expect(h.isLockReleased()).toBe(false);

    releaseDisconnect();
    await Promise.all([d1, d2]);
    expect(disconnectCalls).toBe(1);
    expect(h.isLockReleased()).toBe(true);
  });
});
