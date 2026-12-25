/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from './managed-channel.js';
import {
  MANAGED_DEFAULT_POLL_INTERVAL,
  ManagedChannelDriver,
  type ManagedLedgerState,
  isManagedRegistrationRefusal,
  isManagedSenderAllowed,
  isValidManagedCredential,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from './managed-channel-driver.js';

function makeEvent(id: string, senderId = 'alice'): ManagedInboundEvent {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: 'c1',
      threadId: 'c1',
    },
    senderId,
    chatId: 'c1',
    threadId: 'c1',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: { chatId: 'c1', senderId },
  };
}

function makeControlPlane(
  overrides: Partial<ManagedChannelControlPlane> = {},
): ManagedChannelControlPlane {
  return {
    register: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    submitInbound: vi.fn(async (event) => ({
      inputId: `in-${event.platformEventId}`,
      sessionId: 'sess-1',
      replayed: false,
    })),
    claimDeliveries: vi.fn(async () => []),
    receipt: vi.fn(async () => ({ state: 'delivered' })),
    ...overrides,
  };
}

describe('managed-channel-driver helpers', () => {
  it('validates credentials and poll intervals', () => {
    expect(isValidManagedCredential('abc')).toBe(true);
    expect(isValidManagedCredential('  ')).toBe(false);
    expect(isValidManagedCredential('abc\n')).toBe(false);
    expect(isValidManagedCredential('abc\0')).toBe(false);

    expect(resolveManagedPollInterval(undefined)).toEqual({
      pollInterval: MANAGED_DEFAULT_POLL_INTERVAL,
      rewritten: false,
    });
    expect(resolveManagedPollInterval(500)).toEqual({
      pollInterval: 500,
      rewritten: false,
    });
    expect(resolveManagedPollInterval(10)).toEqual({
      pollInterval: MANAGED_DEFAULT_POLL_INTERVAL,
      rewritten: true,
    });
  });

  it('rejects pairing privatePolicy and evaluates sender policy', () => {
    expect(() =>
      resolveManagedPrivatePolicy(
        'wecom',
        { privatePolicy: 'pairing' },
        'WeCom',
      ),
    ).toThrow(/does not support privatePolicy "pairing"/);
    const policy = resolveManagedPrivatePolicy(
      'wecom',
      { privatePolicy: 'allowlist', allowedUsers: ['alice', 123] },
      'WeCom',
    );
    expect(policy.allowedSenders).toEqual(['alice']);
    expect(isManagedSenderAllowed(policy, 'alice')).toBe(true);
    expect(isManagedSenderAllowed(policy, 'bob')).toBe(false);
    expect(
      isManagedRegistrationRefusal({ status: 404, code: 'channel_not_found' }),
    ).toBe(true);
    expect(
      isManagedRegistrationRefusal({
        status: 409,
        code: 'channel_disconnected',
      }),
    ).toBe(true);
    expect(isManagedRegistrationRefusal({ status: 500 })).toBe(false);
  });
});

describe('ManagedChannelDriver', () => {
  it('holds and stalls on repeated instance-scoped refusals, then resets on fresh held admission', async () => {
    let calls = 0;
    const controlPlane = makeControlPlane({
      submitInbound: vi.fn(async (event) => {
        calls += 1;
        if (calls <= 2) {
          throw Object.assign(new Error('missing workspace'), {
            status: 404,
            code: 'workspace_not_found',
          });
        }
        return {
          inputId: `in-${event.platformEventId}`,
          sessionId: 'sess-1',
          replayed: false,
        };
      }),
    });
    const logs: string[] = [];
    const state: ManagedLedgerState = {
      version: 1,
      generation: 1,
      pending: [
        { eventId: 'e1', event: makeEvent('e1') },
        { eventId: 'e2', event: makeEvent('e2') },
      ],
      outbound: [],
      recent: [],
    };
    const driver = new ManagedChannelDriver({
      label: 'Demo',
      controlPlane,
      policy: {
        adapter: 'wecom',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: (line) => logs.push(line),
      isRunning: () => true,
      persist: () => {},
      logFreshStallReset: true,
    });

    await driver.resubmitPending(state);
    expect(driver.instanceStalled).toBe(true);
    expect(state.pending.map((p) => [p.eventId, p.held])).toEqual([
      ['e2', true],
    ]);
    expect(state.recent).toEqual(['e1']);

    await driver.resubmitPending(state);
    expect(driver.instanceStalled).toBe(false);
    expect(state.instanceRefusals).toBe(0);
    expect(state.pending).toEqual([]);
    expect(logs.some((l) => l.includes('refusal streak is reset'))).toBe(true);
  });

  it('persists outbound before send, rolls back on pre-send persist failure, and replays orphans', async () => {
    const delivery: ManagedClaimedDelivery = {
      deliveryId: 'd1',
      replyContext: { chatId: 'c1' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'hi' }],
    };
    const receipts: ManagedReceipt[] = [];
    const controlPlane = makeControlPlane({
      claimDeliveries: vi.fn(async () => [delivery]),
      receipt: vi.fn(async (_id, receipt) => {
        receipts.push(receipt);
        return { state: 'delivered' };
      }),
    });
    const state: ManagedLedgerState = {
      version: 1,
      generation: 1,
      pending: [],
      outbound: [],
      recent: [],
    };
    let failNextPersist = true;
    let rolledBack = false;
    const sent: string[] = [];
    const driver = new ManagedChannelDriver({
      label: 'Demo',
      controlPlane,
      policy: {
        adapter: 'wecom',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: () => {},
      isRunning: () => true,
      persist: () => {
        if (failNextPersist) {
          failNextPersist = false;
          throw new Error('disk full');
        }
      },
    });

    await driver.pullOutbox(state, {
      resolveTarget: () => ({ ok: true, target: 'c1' }),
      prepareSegment: () => ({
        messageId: 'm1',
        rollback: () => {
          rolledBack = true;
        },
      }),
      sendSegment: async (_d, seg, _target, prepared) => {
        sent.push(seg.text);
        return {
          outcome: 'accepted',
          ordinal: seg.ordinal,
          providerMessageId: prepared.messageId,
          acceptedAt: 100,
        };
      },
    });
    expect(rolledBack).toBe(true);
    expect(sent).toEqual([]);
    expect(state.outbound).toEqual([]);

    // Next pull succeeds and settles the receipt.
    await driver.pullOutbox(state, {
      resolveTarget: () => ({ ok: true, target: 'c1' }),
      prepareSegment: () => ({ messageId: 'm2' }),
      sendSegment: async (_d, seg, _target, prepared) => {
        sent.push(seg.text);
        return {
          outcome: 'accepted',
          ordinal: seg.ordinal,
          providerMessageId: prepared.messageId,
          acceptedAt: 200,
        };
      },
    });
    expect(sent).toEqual(['hi']);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.outcome).toBe('accepted');
    expect(state.outbound).toEqual([]);
  });

  it('supports custom settled-event recording with rollback, custom pending policy, and messageId-less outbound', async () => {
    const dispatched: string[] = [];
    let failPersist = true;
    const logs: string[] = [];
    const controlPlane = makeControlPlane({
      claimDeliveries: vi.fn(async () => [
        {
          deliveryId: 'd-gh',
          replyContext: { owner: 'o', repo: 'r', issueNumber: 1 },
          segments: [{ ordinal: 0, segmentId: 's0', text: 'reply' }],
        },
      ]),
    });
    const state: ManagedLedgerState = {
      version: 1,
      generation: 1,
      pending: [
        { eventId: 'github:allowed', event: makeEvent('github:allowed') },
        {
          eventId: 'github:blocked',
          event: { ...makeEvent('github:blocked'), chatId: 'denied/repo' },
        },
      ],
      outbound: [],
      recent: [],
    };
    const driver = new ManagedChannelDriver({
      label: 'GitHub',
      controlPlane,
      policy: {
        adapter: 'github',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: (line) => logs.push(line),
      isRunning: () => true,
      persist: () => {
        if (failPersist) {
          failPersist = false;
          throw new Error('disk full');
        }
      },
      itemNoun: 'comment',
      isPendingAllowed: (event) => event.chatId !== 'denied/repo',
      policyDropReason: 'the current sender policy or repo allowlist',
      recordSettledEvent: (eventId) => {
        const prev = [...dispatched];
        dispatched.push(eventId);
        return () => {
          dispatched.length = 0;
          dispatched.push(...prev);
        };
      },
    });

    // First resubmit: settle persist fails on github:allowed -> rolls back dispatched;
    // github:blocked drops on custom policy and records into dispatched.
    await driver.resubmitPending(state);
    expect(dispatched).toEqual(['github:blocked']);
    expect(state.pending.map((p) => p.eventId)).toEqual(['github:allowed']);
    expect(
      logs.some((l) =>
        l.includes('refused by the current sender policy or repo allowlist'),
      ),
    ).toBe(true);

    // Second resubmit: settles cleanly.
    await driver.resubmitPending(state);
    expect(dispatched).toEqual(['github:blocked', 'github:allowed']);
    expect(state.pending).toEqual([]);

    // Outbound without pre-assigned messageId does not inject an undefined key.
    let observedOutboundKeys: string[] = [];
    await driver.pullOutbox(state, {
      resolveTarget: () => ({ ok: true, target: 'o/r#1' }),
      prepareSegment: () => ({}),
      sendSegment: async (_d, seg) => {
        observedOutboundKeys = Object.keys(state.outbound[0] ?? {});
        return {
          outcome: 'accepted',
          ordinal: seg.ordinal,
          providerMessageId: '999',
          acceptedAt: 300,
        };
      },
    });
    expect(observedOutboundKeys).toEqual(['deliveryId', 'ordinal']);
    expect(state.outbound).toEqual([]);
  });

  it('honors claimBatchSize and returns the number of deliveries claimed', async () => {
    const delivery: ManagedClaimedDelivery = {
      deliveryId: 'd-one',
      replyContext: { chatId: 'c1' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'hi' }],
    };
    const claimDeliveries = vi
      .fn<ManagedChannelControlPlane['claimDeliveries']>()
      .mockResolvedValueOnce([delivery])
      .mockResolvedValueOnce([]);
    const controlPlane = makeControlPlane({ claimDeliveries });
    const state: ManagedLedgerState = {
      version: 1,
      generation: 1,
      pending: [],
      outbound: [],
      recent: [],
    };
    const driver = new ManagedChannelDriver({
      label: 'Demo',
      controlPlane,
      policy: {
        adapter: 'weixin',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: () => {},
      isRunning: () => true,
      persist: () => {},
      claimBatchSize: 1,
    });
    const callbacks = {
      resolveTarget: () => ({ ok: true as const, target: 'c1' }),
      prepareSegment: () => ({ messageId: 'm1' }),
      sendSegment: async (
        _d: ManagedClaimedDelivery,
        seg: ManagedClaimedDelivery['segments'][number],
      ): Promise<ManagedReceipt> => ({
        outcome: 'accepted',
        ordinal: seg.ordinal,
        providerMessageId: 'm1',
        acceptedAt: 100,
      }),
    };

    await expect(driver.pullOutbox(state, callbacks)).resolves.toBe(1);
    await expect(driver.pullOutbox(state, callbacks)).resolves.toBe(0);
    expect(claimDeliveries).toHaveBeenNthCalledWith(1, 1);
    expect(claimDeliveries).toHaveBeenNthCalledWith(2, 1);

    const defaultClaimDeliveries = vi.fn(async () => []);
    const defaultDriver = new ManagedChannelDriver({
      label: 'Demo',
      controlPlane: makeControlPlane({
        claimDeliveries: defaultClaimDeliveries,
      }),
      policy: {
        adapter: 'wecom',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: () => {},
      isRunning: () => true,
      persist: () => {},
    });
    await expect(defaultDriver.pullOutbox(state, callbacks)).resolves.toBe(0);
    expect(defaultClaimDeliveries).toHaveBeenCalledWith(16);
  });

  it('replays an existing outbound receipt on re-claim instead of sending the segment again', async () => {
    const delivery: ManagedClaimedDelivery = {
      deliveryId: 'd-partial',
      replyContext: { chatId: 'c1' },
      segments: [{ ordinal: 1, segmentId: 's1', text: 'END' }],
    };
    const receipts: ManagedReceipt[] = [];
    const controlPlane = makeControlPlane({
      claimDeliveries: vi.fn(async () => [delivery]),
      receipt: vi.fn(async (_id, receipt) => {
        receipts.push(receipt);
        return { state: 'delivered' };
      }),
    });
    const existingReceipt: ManagedReceipt = {
      outcome: 'accepted',
      ordinal: 1,
      providerMessageId: 'm-original',
      acceptedAt: 100,
    };
    const state: ManagedLedgerState = {
      version: 1,
      generation: 1,
      pending: [],
      outbound: [
        {
          deliveryId: 'd-partial',
          ordinal: 1,
          messageId: 'm-original',
          receipt: existingReceipt,
        },
      ],
      recent: [],
    };
    let sendCalls = 0;
    const driver = new ManagedChannelDriver({
      label: 'Demo',
      controlPlane,
      policy: {
        adapter: 'wecom',
        senderPolicy: 'open',
        allowedSenders: [],
        dispatchMode: 'followup',
      },
      log: () => {},
      isRunning: () => true,
      persist: () => {},
    });

    await driver.pullOutbox(state, {
      resolveTarget: () => ({ ok: true, target: 'c1' }),
      prepareSegment: () => {
        sendCalls += 1;
        return { messageId: 'm-new' };
      },
      sendSegment: async (_d, seg) => {
        sendCalls += 1;
        return {
          outcome: 'accepted',
          ordinal: seg.ordinal,
          providerMessageId: 'm-new',
          acceptedAt: 200,
        };
      },
    });
    expect(sendCalls).toBe(0);
    expect(receipts).toEqual([existingReceipt]);
    expect(state.outbound).toEqual([]);
  });
});
