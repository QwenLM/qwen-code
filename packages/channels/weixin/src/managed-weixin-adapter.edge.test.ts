/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import type { AccountData } from './accounts.js';
import {
  MessageItemType,
  MessageType,
  type GetUpdatesResp,
  type WeixinMessage,
} from './types.js';
import { WEIXIN_POLL_TIMED_OUT } from './weixin-protocol.js';
import { createManagedWeixinClient } from './managed-weixin-deps.js';
import {
  ManagedWeixinAdapter,
  type WeixinSendFailure,
} from './managed-weixin-adapter.js';
import { ManagedWeixinStateStore } from './managed-state.js';

function makeUserMessage(
  id: number | string,
  overrides: Partial<WeixinMessage> & { text?: string } = {},
): WeixinMessage {
  const { text = `hello ${String(id)}`, ...rest } = overrides;
  return {
    message_id: id,
    from_user_id: 'wx_alice@im.wechat',
    message_type: MessageType.USER,
    context_token: `ctx-${String(id)}`,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
    ...rest,
  };
}

class StrictIdentityControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|wx-edge|a1|w1|.';
  boundAccountId?: string;
  registrations: Array<{ platform: string; accountId: string; gen: number }> =
    [];
  admitted: ManagedInboundEvent[] = [];
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  claimCalls = 0;
  refuseReceiptForId?: string;

  async register(req: {
    platform: string;
    accountId: string;
    accountGeneration: number;
  }): Promise<void> {
    // Mirror JdbcChannelInstanceStore: reject accountId drift with 409.
    if (this.boundAccountId && this.boundAccountId !== req.accountId) {
      throw Object.assign(new Error('HTTP 409 channel_identity_conflict'), {
        status: 409,
        code: 'channel_identity_conflict',
      });
    }
    this.boundAccountId = req.accountId;
    this.registrations.push({
      platform: req.platform,
      accountId: req.accountId,
      gen: req.accountGeneration,
    });
  }

  async disconnect(): Promise<void> {}

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    this.admitted.push(event);
    return {
      inputId: `in-${event.platformEventId}`,
      sessionId: 'sess-1',
      replayed: false,
    };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    this.claimCalls += 1;
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    if (this.refuseReceiptForId === deliveryId) {
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: 'delivered' };
  }
}

interface PartialServerDelivery {
  deliveryId: string;
  replyContext: Record<string, unknown>;
  segments: Array<{ ordinal: number; segmentId: string; text: string }>;
  receivedOrdinals: Set<number>;
  state: 'planned' | 'partial' | 'delivered' | 'rejected' | 'unknown';
}

/**
 * Mimics JdbcChannelInstanceStore's partial/resume protocol: claiming a
 * `partial` delivery again returns only the segments without a receipt, so a
 * receipt failure lets the adapter re-claim the remaining segment.
 */
class PartialReclaimControlPlane extends StrictIdentityControlPlane {
  readonly deliveries = new Map<string, PartialServerDelivery>();
  failReceipt?: (deliveryId: string, receipt: ManagedReceipt) => boolean;

  addDelivery(delivery: {
    deliveryId: string;
    replyContext: Record<string, unknown>;
    segments: Array<{ ordinal: number; segmentId: string; text: string }>;
  }): void {
    this.deliveries.set(delivery.deliveryId, {
      ...delivery,
      receivedOrdinals: new Set(),
      state: 'planned',
    });
  }

  override async claimDeliveries(
    limit: number,
  ): Promise<ManagedClaimedDelivery[]> {
    this.claimCalls += 1;
    const claimed: ManagedClaimedDelivery[] = [];
    for (const delivery of this.deliveries.values()) {
      if (claimed.length >= limit) break;
      if (delivery.state !== 'planned' && delivery.state !== 'partial') {
        continue;
      }
      // A partial delivery stays claimable after a failed receipt so repeated
      // ticks exercise the full re-claim path until a receipt settles it.
      claimed.push({
        deliveryId: delivery.deliveryId,
        replyContext: delivery.replyContext,
        segments: delivery.segments
          .filter((segment) => !delivery.receivedOrdinals.has(segment.ordinal))
          .map((segment) => ({ ...segment })),
      });
    }
    return claimed;
  }

  override async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery) {
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'delivery_not_found',
      });
    }
    if (this.failReceipt?.(deliveryId, receipt)) {
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }
    if (receipt.outcome === 'accepted') {
      delivery.receivedOrdinals.add(receipt.ordinal);
      delivery.state =
        delivery.receivedOrdinals.size >= delivery.segments.length
          ? 'delivered'
          : 'partial';
    } else {
      delivery.state = receipt.outcome;
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: delivery.state };
  }
}

describe('ManagedWeixinAdapter review edge cases', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;
  let server: Server | undefined;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'weixin-edge-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'weixin-edge-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('admits both adjacent uint64 message_ids (9223372036854775808 & 9223372036854775809) from raw HTTP JSON without precision loss', async () => {
    const rawJson =
      '{"ret":0,"get_updates_buf":"buf-u64-next","msgs":[' +
      '{"message_id":9223372036854775808,"from_user_id":"wx_alice@im.wechat","message_type":1,"context_token":"ctx-u64-1","item_list":[{"type":1,"text_item":{"text":"msg one"}}]},' +
      '{"message_id":9223372036854775809,"from_user_id":"wx_alice@im.wechat","message_type":1,"context_token":"ctx-u64-2","item_list":[{"type":1,"text_item":{"text":"msg two"}}]}' +
      ']}';
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(rawJson);
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const client = createManagedWeixinClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'tok-u64',
    });
    const plane = new StrictIdentityControlPlane();
    const adapter = new ManagedWeixinAdapter({
      name: 'wx-u64',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-u64',
        userId: 'bot-u64@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: (cursor, signal) => client.getUpdates(cursor, signal),
        sendMessage: async () => {},
        lock: async () => async () => {},
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'weixin:9223372036854775808',
      'weixin:9223372036854775809',
    ]);
    expect(plane.admitted.map((e) => e.text)).toEqual(['msg one', 'msg two']);

    // Re-polling the same payload dedupes both distinct uint64 IDs.
    await adapter.tick();
    expect(plane.admitted).toHaveLength(2);
    await adapter.disconnect();
  });

  it('pauses outbound claims during session expiry (errcode -14 or ret -14), keeps reporting orphan receipts, and resumes only on server-confirmed recovery', async () => {
    const plane = new StrictIdentityControlPlane();
    const sent: string[] = [];
    const attempts: string[] = [];
    let pollResp: GetUpdatesResp = { ret: 0, msgs: [], get_updates_buf: 'b1' };
    let sendFail: WeixinSendFailure | undefined;

    const adapter = new ManagedWeixinAdapter({
      name: 'wx-exp',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-exp',
        userId: 'bot-exp@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: async () => pollResp,
        sendMessage: async (_to, text) => {
          attempts.push(text);
          if (sendFail) throw sendFail;
          sent.push(text);
        },
        lock: async () => async () => {},
        now: () => 1700000000000,
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();

    // Create one orphaned outbound receipt first while session is healthy.
    plane.refuseReceiptForId = 'd-orphan';
    plane.outbox.push({
      deliveryId: 'd-orphan',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'already-sent' }],
    });
    await adapter.tick();
    expect(sent).toEqual(['already-sent']);
    expect(plane.claimCalls).toBe(1);

    // Queue two new deliveries while session expires via errcode -14, then ret -14,
    // then a locally synthesized poll timeout (must NOT clear expiry).
    plane.refuseReceiptForId = undefined;
    plane.outbox.push(
      {
        deliveryId: 'd-queued-1',
        replyContext: {
          toUserId: 'wx_alice@im.wechat',
          contextToken: 'ctx-1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'reply-1' }],
      },
      {
        deliveryId: 'd-queued-2',
        replyContext: {
          toUserId: 'wx_alice@im.wechat',
          contextToken: 'ctx-1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'reply-2' }],
      },
    );

    pollResp = { ret: 0, errcode: -14, errmsg: 'session expired' };
    await adapter.tick();
    // Orphan receipt still reported while expired, but 0 new claims & 0 new sends.
    expect(plane.receipts.map((r) => r.deliveryId)).toEqual(['d-orphan']);
    expect(plane.claimCalls).toBe(1);
    expect(sent).toEqual(['already-sent']);

    // Local poll timeout synthetic response must not falsely mark session recovered.
    const timedOutResp: GetUpdatesResp = {
      ret: 0,
      msgs: [],
      get_updates_buf: 'b1',
    };
    Object.defineProperty(timedOutResp, WEIXIN_POLL_TIMED_OUT, {
      value: true,
      enumerable: false,
    });
    pollResp = timedOutResp;
    await adapter.tick();
    expect(plane.claimCalls).toBe(1);
    expect(sent).toEqual(['already-sent']);

    // Real server-confirmed healthy 200 resumes claiming and delivers both queued replies.
    pollResp = { ret: 0, msgs: [], get_updates_buf: 'b1' };
    await adapter.tick();
    // Each queued delivery is claimed one at a time, then one terminating empty claim.
    expect(plane.claimCalls).toBe(4);
    expect(sent).toEqual(['already-sent', 'reply-1', 'reply-2']);
    expect(plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-orphan',
      'd-queued-1',
      'd-queued-2',
    ]);

    // From a healthy session, ret === -14 alone (no errcode) must independently
    // arm sessionExpired and prevent claiming a newly queued delivery.
    plane.outbox.push({
      deliveryId: 'd-ret-minus14',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'held-by-ret-14' }],
    });
    pollResp = { ret: -14, errmsg: 'session expired on ret' };
    await adapter.tick();
    expect(plane.claimCalls).toBe(4);
    expect(sent).toEqual(['already-sent', 'reply-1', 'reply-2']);

    // Recover from ret === -14 and verify the held delivery now lands.
    pollResp = { ret: 0, msgs: [], get_updates_buf: 'b1' };
    await adapter.tick();
    expect(plane.claimCalls).toBe(6);
    expect(sent).toEqual([
      'already-sent',
      'reply-1',
      'reply-2',
      'held-by-ret-14',
    ]);

    // If sendMessage itself encounters -14, only the first delivery was claimed;
    // the second stays queued server-side (not claimed and abandoned) and lands
    // exactly once after recovery without re-sending the first.
    sendFail = Object.assign(new Error('expired on send'), {
      definitive: false,
      sessionExpired: true,
    });
    plane.outbox.push(
      {
        deliveryId: 'd-send-exp-1',
        replyContext: {
          toUserId: 'wx_alice@im.wechat',
          contextToken: 'ctx-1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'will-fail-14' }],
      },
      {
        deliveryId: 'd-send-exp-2',
        replyContext: {
          toUserId: 'wx_alice@im.wechat',
          contextToken: 'ctx-1',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'must-not-attempt' }],
      },
    );
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-send-exp-1',
      receipt: { outcome: 'unknown' },
    });
    expect(plane.claimCalls).toBe(7);
    expect(plane.outbox.map((d) => d.deliveryId)).toEqual(['d-send-exp-2']);

    // Next tick with a local timeout still pauses claiming because send tripped sessionExpired.
    sendFail = undefined;
    pollResp = timedOutResp;
    plane.outbox.push({
      deliveryId: 'd-after-send-exp',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'wait-for-recovery' }],
    });
    const claimsBeforePause = plane.claimCalls;
    await adapter.tick();
    expect(plane.claimCalls).toBe(claimsBeforePause);
    expect(plane.outbox.map((d) => d.deliveryId)).toEqual([
      'd-send-exp-2',
      'd-after-send-exp',
    ]);

    // Recovery claims and sends the remaining deliveries exactly once, while the
    // delivery that failed with -14 is never re-sent.
    pollResp = { ret: 0, msgs: [], get_updates_buf: 'b1' };
    await adapter.tick();
    expect(plane.claimCalls).toBe(claimsBeforePause + 3);
    expect(plane.outbox).toHaveLength(0);
    expect(sent).toEqual([
      'already-sent',
      'reply-1',
      'reply-2',
      'held-by-ret-14',
      'must-not-attempt',
      'wait-for-recovery',
    ]);
    expect(attempts.filter((text) => text === 'will-fail-14')).toHaveLength(1);
    expect(attempts.filter((text) => text === 'must-not-attempt')).toHaveLength(
      1,
    );
    expect(
      plane.receipts.find((r) => r.deliveryId === 'd-send-exp-1')?.receipt
        .outcome,
    ).toBe('unknown');
    expect(
      plane.receipts.find((r) => r.deliveryId === 'd-send-exp-2')?.receipt
        .outcome,
    ).toBe('accepted');
    expect(
      plane.receipts.find((r) => r.deliveryId === 'd-after-send-exp')?.receipt
        .outcome,
    ).toBe('accepted');

    await adapter.disconnect();
  });

  it('preserves accountId, ledger directory, and cursor across token rotation for the same account', async () => {
    const plane = new StrictIdentityControlPlane();
    const cursorsSeen: string[] = [];

    const makeAdapter = (stored: AccountData) =>
      new ManagedWeixinAdapter({
        name: 'wx-rotate',
        cwd,
        config: {
          type: 'weixin',
          allowedUsers: ['wx_alice@im.wechat'],
        },
        controlPlane: plane,
        deps: {
          getUpdates: async (cursor) => {
            cursorsSeen.push(cursor);
            return {
              ret: 0,
              get_updates_buf: 'buf-before-rotation',
              msgs:
                cursor === ''
                  ? [makeUserMessage(1, { text: 'before rotate' })]
                  : [],
            };
          },
          sendMessage: async () => {},
          lock: async () => async () => {},
          loadAccount: () => stored,
          log: () => {},
        },
        pollLoop: false,
      });

    const first = makeAdapter({
      token: 'token-rotation-v1',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'bot-stable-acct@im.bot',
      savedAt: '2026-12-20T00:00:00.000Z',
    });
    await first.connect();
    await first.tick();
    const firstStateFile = first.stateFile;
    await first.disconnect();

    // Rotate token while keeping the same account userId: must re-register
    // without 409 channel_identity_conflict and resume from buf-before-rotation.
    const second = makeAdapter({
      token: 'token-rotation-v2-brand-new',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'bot-stable-acct@im.bot',
      savedAt: '2026-12-20T01:00:00.000Z',
    });
    expect(second.stateFile).toBe(firstStateFile);
    await second.connect();
    await second.tick();
    expect(plane.registrations).toEqual([
      { platform: 'weixin', accountId: 'bot-stable-acct@im.bot', gen: 1 },
      { platform: 'weixin', accountId: 'bot-stable-acct@im.bot', gen: 1 },
    ]);
    expect(cursorsSeen).toEqual(['', 'buf-before-rotation']);
    await second.disconnect();
  });

  it('drains a 289-message batch (> PENDING_LIMIT + RECENT_LIMIT) completely without replay livelock and rolls back batchProgress on persist failure', async () => {
    const plane = new StrictIdentityControlPlane();
    const batch = Array.from({ length: 289 }, (_, i) =>
      makeUserMessage(i + 1, { text: `bulk-${i + 1}` }),
    );
    const pollCursors: string[] = [];
    let injectLocalTimeoutOnce = false;

    const adapter = new ManagedWeixinAdapter({
      name: 'wx-bulk',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-bulk',
        userId: 'bot-bulk@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: async (cursor) => {
          pollCursors.push(cursor);
          if (injectLocalTimeoutOnce) {
            injectLocalTimeoutOnce = false;
            const timedOut: GetUpdatesResp = {
              ret: 0,
              msgs: [],
              get_updates_buf: cursor,
            };
            Object.defineProperty(timedOut, WEIXIN_POLL_TIMED_OUT, {
              value: true,
              enumerable: false,
            });
            return timedOut;
          }
          return {
            ret: 0,
            get_updates_buf: 'buf-after-289',
            msgs: cursor === '' ? batch : [],
          };
        },
        sendMessage: async () => {},
        lock: async () => async () => {},
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();

    // Fail the very first poll persist to prove batchProgress rolls back cleanly too,
    // then keep the ledger synchronous but fsync-free so the 289-message drain does
    // not approach the 5s timeout under parallel suite load.
    const saveSpy = vi
      .spyOn(ManagedWeixinStateStore.prototype, 'save')
      .mockImplementation((state) => {
        writeFileSync(adapter.stateFile, JSON.stringify(state), 'utf8');
      });
    saveSpy.mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    const afterFailedPersist = JSON.parse(
      readFileSync(adapter.stateFile, 'utf8'),
    );
    expect(afterFailedPersist.batchProgress).toBeUndefined();
    expect(afterFailedPersist.cursor).toBeUndefined();

    // Drain 9 chunks (288 msgs), then inject a local poll timeout before the
    // final chunk to verify timeout never wipes batchProgress and causes replay.
    for (let round = 0; round < 9; round++) {
      await adapter.tick();
    }
    expect(plane.admitted).toHaveLength(288);
    injectLocalTimeoutOnce = true;
    await adapter.tick();
    const afterMidTimeout = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterMidTimeout.batchProgress).toEqual({
      cursor: '',
      offset: 288,
      anchorIndex: 287,
      anchorEventId: 'weixin:288',
    });

    // Final tick drains message #289 and advances the cursor.
    await adapter.tick();

    expect(plane.admitted).toHaveLength(289);
    const admittedIds = plane.admitted.map((e) => e.platformEventId);
    expect(new Set(admittedIds).size).toBe(289);
    expect(admittedIds[0]).toBe('weixin:1');
    expect(admittedIds[288]).toBe('weixin:289');

    const finalState = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(finalState.cursor).toBe('buf-after-289');
    expect(finalState.batchProgress).toBeUndefined();
    expect(finalState.pending).toEqual([]);
    // Cursor stayed '' for all 10 chunks (plus the failed-persist and mid-timeout ticks).
    expect(pollCursors.every((c) => c === '')).toBe(true);

    await adapter.disconnect();
  });

  it('does not skip the message after the anchor when bot echoes shift position on replay', async () => {
    const plane = new StrictIdentityControlPlane();
    const userMessages = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        makeUserMessage(i + 1, { text: `u-${i + 1}` }),
      );
    const botEcho: WeixinMessage = {
      message_id: 99999,
      from_user_id: 'bot@im.bot',
      message_type: MessageType.BOT,
      item_list: [],
    };
    let replayWithoutEcho = false;
    let returnEmptyOnce = false;

    const adapter = new ManagedWeixinAdapter({
      name: 'wx-echo-shift',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-echo',
        userId: 'bot-echo@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: async () => {
          if (returnEmptyOnce) {
            returnEmptyOnce = false;
            return {
              ret: 0,
              msgs: [],
              get_updates_buf: 'buf-empty-must-not-advance',
            };
          }
          return {
            ret: 0,
            get_updates_buf: 'buf-echo-final',
            msgs: replayWithoutEcho
              ? userMessages(33)
              : [
                  ...userMessages(32),
                  botEcho,
                  makeUserMessage(33, { text: 'u-33' }),
                ],
          };
        },
        sendMessage: async () => {},
        lock: async () => async () => {},
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual(
      Array.from({ length: 32 }, (_, i) => `weixin:${i + 1}`),
    );
    const afterFirst = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterFirst.batchProgress).toEqual({
      cursor: '',
      offset: 33,
      anchorIndex: 31,
      anchorEventId: 'weixin:32',
    });
    expect(afterFirst.cursor).toBeUndefined();

    // A healthy empty page must not clear the active checkpoint or advance the
    // cursor; otherwise a resumed backlog would restart at index 0.
    returnEmptyOnce = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(32);
    const afterEmpty = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterEmpty.batchProgress).toEqual({
      cursor: '',
      offset: 33,
      anchorIndex: 31,
      anchorEventId: 'weixin:32',
    });
    expect(afterEmpty.cursor).toBeUndefined();

    // Replay the same cursor with the bot echo removed: message 33 shifts from
    // index 33 to index 32, right after the anchor at index 31.
    replayWithoutEcho = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(33);
    expect(plane.admitted.at(-1)?.platformEventId).toBe('weixin:33');
    expect(plane.admitted.at(-1)?.text).toBe('u-33');
    const finalState = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(finalState.cursor).toBe('buf-echo-final');
    expect(finalState.batchProgress).toBeUndefined();

    await adapter.disconnect();
  });

  it('reclaims a partial delivery after a single receipt failure without re-sending the accepted segment', async () => {
    const plane = new PartialReclaimControlPlane();
    const attempts: Array<{ text: string; messageId: string }> = [];
    plane.addDelivery({
      deliveryId: 'd-partial-once',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [
        { ordinal: 0, segmentId: 's0', text: 'first' },
        { ordinal: 1, segmentId: 's1', text: 'END' },
      ],
    });
    let failOrdinalOneOnce = true;
    plane.failReceipt = (_deliveryId, receipt) => {
      if (
        failOrdinalOneOnce &&
        receipt.outcome === 'accepted' &&
        receipt.ordinal === 1
      ) {
        failOrdinalOneOnce = false;
        return true;
      }
      return false;
    };
    const adapter = new ManagedWeixinAdapter({
      name: 'wx-partial-once',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-partial',
        userId: 'bot-partial@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: async (cursor) => ({
          ret: 0,
          msgs: [],
          get_updates_buf: cursor,
        }),
        sendMessage: async (_to, text, messageId) => {
          attempts.push({ text, messageId });
        },
        lock: async () => async () => {},
        now: () => 1700000000000,
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();
    await adapter.tick();
    expect(attempts.map((a) => a.text)).toEqual(['first', 'END']);
    expect(plane.claimCalls).toBe(1);
    const afterFailedReceipt = JSON.parse(
      readFileSync(adapter.stateFile, 'utf8'),
    );
    expect(afterFailedReceipt.outbound).toEqual([
      expect.objectContaining({
        deliveryId: 'd-partial-once',
        ordinal: 1,
        receipt: expect.objectContaining({ outcome: 'accepted' }),
      }),
    ]);
    expect(plane.deliveries.get('d-partial-once')?.state).toBe('partial');

    // Next tick: orphan receipt replay settles segment 1; no segment is re-sent.
    await adapter.tick();
    expect(attempts.map((a) => a.text)).toEqual(['first', 'END']);
    expect(plane.claimCalls).toBe(2); // one terminating empty claim
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toEqual([]);
    expect(
      plane.receipts.flatMap((entry) =>
        entry.receipt.outcome === 'accepted' ? [entry.receipt.ordinal] : [],
      ),
    ).toEqual([0, 1]);
    expect(plane.deliveries.get('d-partial-once')?.state).toBe('delivered');

    await adapter.disconnect();
  });

  it('does not resend an accepted segment across ticks when receipt reporting keeps failing and the partial delivery is reclaimed', async () => {
    const plane = new PartialReclaimControlPlane();
    const attempts: Array<{ text: string; messageId: string }> = [];
    plane.addDelivery({
      deliveryId: 'd-partial-persist',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [
        { ordinal: 0, segmentId: 's0', text: 'first' },
        { ordinal: 1, segmentId: 's1', text: 'END' },
      ],
    });
    let failOrdinalOne = true;
    plane.failReceipt = (_deliveryId, receipt) =>
      failOrdinalOne && receipt.outcome === 'accepted' && receipt.ordinal === 1;
    const adapter = new ManagedWeixinAdapter({
      name: 'wx-partial-persist',
      cwd,
      config: {
        type: 'weixin',
        token: 'tok-partial',
        userId: 'bot-partial@im.bot',
        allowedUsers: ['wx_alice@im.wechat'],
      },
      controlPlane: plane,
      deps: {
        getUpdates: async (cursor) => ({
          ret: 0,
          msgs: [],
          get_updates_buf: cursor,
        }),
        sendMessage: async (_to, text, messageId) => {
          attempts.push({ text, messageId });
        },
        lock: async () => async () => {},
        now: () => 1700000000000,
        log: () => {},
      },
      pollLoop: false,
    });

    await adapter.connect();
    await adapter.tick();
    expect(attempts.map((a) => a.text)).toEqual(['first', 'END']);
    const endMessageId = attempts[1]?.messageId;
    expect(endMessageId).toBeTruthy();
    expect(plane.deliveries.get('d-partial-persist')?.state).toBe('partial');

    // Two more ticks while the receipt keeps failing: orphan replay is
    // contained and pullOutbox reclaims the partial delivery, but the existing
    // ledger receipt must be replayed instead of sending segment 1 again.
    await adapter.tick();
    await adapter.tick();
    expect(attempts.map((a) => a.text)).toEqual(['first', 'END']);
    expect(attempts[1]?.messageId).toBe(endMessageId);
    expect(plane.claimCalls).toBe(3);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toHaveLength(1);

    failOrdinalOne = false;
    await adapter.tick();
    expect(attempts.map((a) => a.text)).toEqual(['first', 'END']);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toEqual([]);
    expect(plane.deliveries.get('d-partial-persist')?.state).toBe('delivered');

    await adapter.disconnect();
  });
});
