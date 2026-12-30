/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import type { FeishuMessageEvent } from './feishu-protocol.js';
import {
  ManagedFeishuAdapter,
  feishuSettings,
  type FeishuSendFailure,
  type ManagedFeishuAdapterDeps,
} from './managed-feishu-adapter.js';
import { MANAGED_FEISHU_PENDING_LIMIT } from './managed-state.js';

function makeFeishuEvent(
  id: string,
  overrides: {
    chatId?: string;
    chatType?: string;
    messageType?: string;
    content?: string;
    senderType?: string;
    openId?: string;
  } = {},
): FeishuMessageEvent {
  return {
    message: {
      message_id: id,
      chat_id: overrides.chatId ?? 'oc_chat1',
      chat_type: overrides.chatType ?? 'p2p',
      message_type: overrides.messageType ?? 'text',
      content: overrides.content ?? JSON.stringify({ text: `hello ${id}` }),
    },
    sender: {
      sender_type: overrides.senderType ?? 'user',
      sender_id:
        overrides.openId === ''
          ? {}
          : { open_id: overrides.openId ?? 'ou_alice' },
    },
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|lark|a1|w1|.';
  registrations: Array<{ platform: string; accountId: string; gen: number }> =
    [];
  admitted: ManagedInboundEvent[] = [];
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  disconnected = 0;
  refuseSubmit?: { status: number; code?: string };
  refuseReceipt?: { status: number; code?: string };

  async register(req: {
    platform: string;
    accountId: string;
    accountGeneration: number;
  }): Promise<void> {
    this.registrations.push({
      platform: req.platform,
      accountId: req.accountId,
      gen: req.accountGeneration,
    });
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    if (this.refuseSubmit) {
      throw Object.assign(new Error(`HTTP ${this.refuseSubmit.status}`), {
        status: this.refuseSubmit.status,
        code: this.refuseSubmit.code,
      });
    }
    this.admitted.push(event);
    return {
      inputId: `in-${event.platformEventId}`,
      sessionId: 'sess-1',
      replayed: false,
    };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    if (this.refuseReceipt) {
      throw Object.assign(new Error(`HTTP ${this.refuseReceipt.status}`), {
        status: this.refuseReceipt.status,
        code: this.refuseReceipt.code,
      });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: 'delivered' };
  }
}

describe('ManagedFeishuAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'feishu-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'feishu-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(configOverrides: Record<string, unknown> = {}) {
    const plane = new FakeControlPlane();
    const sent: Array<{ chatId: string; text: string; messageId: string }> = [];
    const logs: string[] = [];
    let push: ((event: FeishuMessageEvent) => void) | undefined;
    let triggerCompromise: (() => void) | undefined;
    let sendFail: FeishuSendFailure | undefined;

    const deps: ManagedFeishuAdapterDeps = {
      createStreamClient: (_settings, onMessage) => {
        push = onMessage;
        return {
          connect: vi.fn(async () => undefined),
          disconnect: vi.fn(),
        };
      },
      sendMessage: async (chatId, text, messageId) => {
        if (sendFail) throw sendFail;
        sent.push({ chatId, text, messageId });
      },
      lock: async (_dir, onCompromised) => {
        triggerCompromise = onCompromised;
        return async () => {};
      },
      now: () => 1700000000000,
      log: (line) => logs.push(line),
    };

    const adapter = new ManagedFeishuAdapter({
      name: 'lark',
      cwd,
      config: {
        type: 'feishu',
        clientId: 'cli_app1',
        clientSecret: 'sec_app1',
        allowedUsers: ['ou_alice'],
        ...configOverrides,
      },
      controlPlane: plane,
      deps,
      pollLoop: false,
    });

    return {
      adapter,
      plane,
      sent,
      logs,
      push: (e: FeishuMessageEvent) => push!(e),
      compromise: () => triggerCompromise!(),
      setSendFail: (err?: FeishuSendFailure) => {
        sendFail = err;
      },
    };
  }

  it('validates settings and rejects pairing policy and webhookPort', () => {
    expect(() => feishuSettings({ clientSecret: 's' })).toThrow(/clientId/);
    expect(() =>
      feishuSettings({ clientId: 'a\n', clientSecret: 's' }),
    ).toThrow(/clientId/);
    expect(() =>
      feishuSettings({ clientId: 'a', clientSecret: 's', webhookPort: 8080 }),
    ).toThrow(/does not support webhookPort/);
    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /does not support privatePolicy "pairing"/,
    );
  });

  it('registers feishu, admits private text once, skips group/app/non-text/disallowed', async () => {
    const { adapter, plane, logs, push } = setup();
    await adapter.connect();
    expect(plane.registrations).toEqual([
      { platform: 'feishu', accountId: 'cli_app1', gen: 1 },
    ]);

    push(makeFeishuEvent('m1'));
    push(makeFeishuEvent('m1')); // dedupe while pending
    push(makeFeishuEvent('m-app', { senderType: 'app' }));
    push(makeFeishuEvent('m-grp', { chatType: 'group' }));
    push(makeFeishuEvent('m-img', { messageType: 'image', content: '{}' }));
    push(makeFeishuEvent('m-bad-sender', { openId: 'ou_mallory' }));

    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    expect(plane.admitted[0]?.platformEventId).toBe('feishu:m1');
    expect(plane.admitted[0]?.text).toBe('hello m1');
    expect(plane.admitted[0]?.replyContext).toEqual({
      chatId: 'oc_chat1',
      senderId: 'ou_alice',
      appId: 'cli_app1',
    });
    expect(logs.some((l) => l.includes('group message m-grp'))).toBe(true);
    expect(logs.some((l) => l.includes('message_type image'))).toBe(true);
    expect(
      logs.some((l) => l.includes('sender ou_mallory is not allowed')),
    ).toBe(true);

    // Redelivery after settle is deduped via recent window.
    push(makeFeishuEvent('m1'));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('stalls on repeated instance-scoped refusals, probes held claim, and resets on fresh admission', async () => {
    const { adapter, plane, push } = setup();
    await adapter.connect();
    push(makeFeishuEvent('m1'));
    push(makeFeishuEvent('m2'));
    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    await adapter.tick();
    const afterStall = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('feishu:m2');
    expect(afterStall.pending[0].held).toBe(true);

    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual(['feishu:m2']);
    const afterRecover = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterRecover.pending).toEqual([]);
    expect(afterRecover.instanceRefusals).toBe(0);
    await adapter.disconnect();
  });

  it('sends claimed segments, classifies definitive vs unknown failures, and replays orphans', async () => {
    const { adapter, plane, sent, setSendFail } = setup();
    await adapter.connect();
    plane.outbox.push({
      deliveryId: 'd-ok',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [
        { ordinal: 0, segmentId: 's0', text: 'first' },
        { ordinal: 1, segmentId: 's1', text: 'second' },
      ],
    });
    plane.outbox.push({
      deliveryId: 'd-bad-chat',
      replyContext: {
        chatId: '../evil',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['first', 'second']);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({ outcome: 'accepted', ordinal: 0 }),
      },
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({ outcome: 'accepted', ordinal: 1 }),
      },
      { deliveryId: 'd-bad-chat', receipt: { outcome: 'rejected' } },
    ]);

    // Definitive failure -> rejected; ambiguous failure -> unknown.
    const defErr: FeishuSendFailure = Object.assign(new Error('400'), {
      definitive: true,
    });
    setSendFail(defErr);
    plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'x' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-def',
      receipt: { outcome: 'rejected' },
    });

    setSendFail(new Error('timeout'));
    plane.outbox.push({
      deliveryId: 'd-unk',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'y' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-unk',
      receipt: { outcome: 'unknown' },
    });

    // Transient receipt failure leaves outbound entry and replays without re-sending.
    setSendFail(undefined);
    const sendsBefore = sent.length;
    plane.refuseReceipt = { status: 503 };
    plane.outbox.push({
      deliveryId: 'd-orphan',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'z' }],
    });
    await adapter.tick();
    expect(sent.length).toBe(sendsBefore + 1);
    plane.refuseReceipt = undefined;
    await adapter.tick();
    expect(sent.length).toBe(sendsBefore + 1);
    expect(plane.receipts.at(-1)?.deliveryId).toBe('d-orphan');
    expect(plane.receipts.at(-1)?.receipt.outcome).toBe('accepted');

    await adapter.disconnect();
  });

  it('drops with latched diagnostic when pending is full and stops writing on lock compromise', async () => {
    const { adapter, plane, logs, push, compromise } = setup();
    await adapter.connect();
    for (let i = 0; i < MANAGED_FEISHU_PENDING_LIMIT + 3; i++) {
      push(makeFeishuEvent(`cap-${i}`));
    }
    expect(
      logs.filter((l) => l.includes('no durable claim slot')),
    ).toHaveLength(1);

    const beforeCompromise = readFileSync(adapter.stateFile, 'utf8');
    compromise();
    push(makeFeishuEvent('after-compromise'));
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(beforeCompromise);
  });

  it('contains a transient orphan-receipt refusal so connect and later deliveries are never starved', async () => {
    const first = setup();
    await first.adapter.connect();
    first.plane.refuseReceipt = { status: 503 };
    first.plane.outbox.push({
      deliveryId: 'd-stuck',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'stuck' }],
    });
    await first.adapter.tick();
    await first.adapter.disconnect();

    // Restart with the stuck orphan still returning 503: connect() must still
    // succeed and tick() must still deliver a newer reply without stalling.
    const second = setup();
    let refuseId = 'd-stuck';
    const origReceipt = second.plane.receipt.bind(second.plane);
    second.plane.receipt = async (id, r) => {
      if (id === refuseId) {
        throw Object.assign(new Error('HTTP 503'), { status: 503 });
      }
      return origReceipt(id, r);
    };
    await second.adapter.connect();
    second.plane.outbox.push({
      deliveryId: 'd-next',
      replyContext: {
        chatId: 'oc_chat1',
        senderId: 'ou_alice',
        appId: 'cli_app1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'next' }],
    });
    await second.adapter.tick();
    expect(second.sent.map((s) => s.text)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual(['d-next']);

    // Once the fault clears, the orphan settles without re-sending.
    refuseId = '';
    await second.adapter.tick();
    expect(second.sent.map((s) => s.text)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-next',
      'd-stuck',
    ]);
    await second.adapter.disconnect();
  });
});
