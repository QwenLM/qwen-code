/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireManagedChannelLock,
  type ManagedChannelControlPlane,
  type ManagedClaimedDelivery,
  type ManagedInboundEvent,
  type ManagedReceipt,
} from '@qwen-code/channel-base';
import {
  DwsCommandError,
  type DwsIdentity,
  type DwsImMessage,
} from './dws-client.js';
import { DwsEventProcessError } from './dws-event-stream.js';
import {
  DWS_EVENT_STABLE_RESET_MS,
  createDwsSendFailure,
} from './dws-protocol.js';
import {
  ManagedDwsAdapter,
  dwsSettings,
  type DwsReplyContext,
  type ManagedDwsAdapterDeps,
} from './managed-dws-adapter.js';
import { createManagedDwsSender } from './managed-dws-deps.js';
import { MANAGED_DWS_PENDING_LIMIT } from './managed-state.js';

function makeDwsMessage(overrides: Partial<DwsImMessage> = {}): DwsImMessage {
  return {
    type: 'user_im_message_receive_o2o_all',
    eventId: 'evt-1',
    messageId: 'msg-1',
    conversationId: 'cid-1',
    content: 'hello dws',
    senderId: 'ding-alice',
    senderName: 'Alice',
    ...overrides,
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|work|a1|w1|.';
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

describe('ManagedDwsAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'dws-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'dws-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(
    configOverrides: Record<string, unknown> = {},
    options: {
      identity?: DwsIdentity;
      reconnectBaseDelayMs?: number;
      reconnectMaxDelayMs?: number;
      useRealLock?: boolean;
      sendMessage?: ManagedDwsAdapterDeps['sendMessage'];
      now?: () => number;
      pollLoop?: boolean;
    } = {},
  ) {
    const plane = new FakeControlPlane();
    const sent: Array<{
      target: DwsReplyContext;
      text: string;
      idempotencyKey: string;
    }> = [];
    const logs: string[] = [];
    const callOrder: string[] = [];
    let push: ((msg: DwsImMessage) => void) | undefined;
    let pushError: ((err: Error) => void) | undefined;
    let closeCurrentStream: (() => void) | undefined;
    let stopCount = 0;
    let subscribeCount = 0;
    let triggerCompromise: (() => void) | undefined;
    let sendFail: unknown;
    let releasedLocks = 0;

    const deps: ManagedDwsAdapterDeps = {
      createClient: () => ({
        assertCompatible: async () => {
          callOrder.push('assertCompatible');
        },
        assertAuthenticated: async () => {
          callOrder.push('assertAuthenticated');
          return (
            options.identity ?? {
              profile: 'corp-a',
              selfSenderIds: ['ding-self'],
            }
          );
        },
        subscribeToIm: async (source, onMessage, onError) => {
          callOrder.push(`subscribeToIm:${source.kind}`);
          subscribeCount += 1;
          push = (msg) => {
            void onMessage(msg);
          };
          pushError = onError;
          let resolveClosed!: () => void;
          const closed = new Promise<void>((resolve) => {
            resolveClosed = resolve;
          });
          closeCurrentStream = () => resolveClosed();
          return {
            stop: () => {
              stopCount += 1;
              resolveClosed();
            },
            closed,
          };
        },
      }),
      sendMessage:
        options.sendMessage ??
        (async (target, text, idempotencyKey) => {
          if (sendFail) throw sendFail;
          sent.push({ target, text, idempotencyKey });
        }),
      lock: options.useRealLock
        ? (dir, onCompromised) => {
            callOrder.push('lock');
            triggerCompromise = onCompromised;
            return acquireManagedChannelLock(dir, onCompromised);
          }
        : async (_dir, onCompromised) => {
            callOrder.push('lock');
            triggerCompromise = onCompromised;
            return async () => {
              releasedLocks += 1;
            };
          },
      now: options.now ?? (() => 1_700_000_000_000),
      log: (line) => logs.push(line),
      reconnectBaseDelayMs: options.reconnectBaseDelayMs,
      reconnectMaxDelayMs: options.reconnectMaxDelayMs,
    };

    const origRegister = plane.register.bind(plane);
    plane.register = async (req) => {
      callOrder.push(`register:${req.platform}:${req.accountId}`);
      return origRegister(req);
    };

    const config: Record<string, unknown> = {
      type: 'dws',
      profile: 'corp-a',
      allowedUsers: ['ding-alice'],
      ...configOverrides,
    };
    if (
      Object.prototype.hasOwnProperty.call(configOverrides, 'profile') &&
      configOverrides['profile'] === undefined
    ) {
      delete config['profile'];
    }

    const adapter = new ManagedDwsAdapter({
      name: 'work',
      cwd,
      config,
      controlPlane: plane,
      deps,
      pollLoop: options.pollLoop ?? false,
    });

    return {
      adapter,
      plane,
      sent,
      logs,
      callOrder,
      push: (m: DwsImMessage) => push!(m),
      pushError: (e: Error) => pushError!(e),
      closeStream: () => closeCurrentStream!(),
      getStopCount: () => stopCount,
      getSubscribeCount: () => subscribeCount,
      getReleasedLocks: () => releasedLocks,
      compromise: () => triggerCompromise!(),
      setSendFail: (err?: unknown) => {
        sendFail = err;
      },
    };
  }

  it('validates settings and fails closed on invalid profile, executable, watchTodos, groupPolicy, or pairing', () => {
    expect(dwsSettings({})).toMatchObject({
      executable: 'dws',
      pollInterval: 2000,
    });
    expect(
      dwsSettings({
        profile: ' corp-a ',
        executable: ' /usr/local/bin/dws ',
        groupPolicy: 'disabled',
        watchTodos: false,
      }),
    ).toMatchObject({
      profile: 'corp-a',
      executable: '/usr/local/bin/dws',
    });

    expect(() => dwsSettings({ profile: '' })).toThrow(/exactly one login/);
    expect(() => dwsSettings({ profile: 'a,b' })).toThrow(/exactly one login/);
    expect(() => dwsSettings({ profile: 'a\nb' })).toThrow(/exactly one login/);
    expect(() => dwsSettings({ executable: '   ' })).toThrow(/executable/);
    expect(() => dwsSettings({ executable: 'dws\n' })).toThrow(/executable/);
    expect(() => dwsSettings({ watchTodos: true })).toThrow(
      /does not support watchTodos/,
    );
    expect(() => dwsSettings({ watchTodos: 'true' })).toThrow(
      /watchTodos must be a boolean/,
    );
    expect(() => dwsSettings({ groupPolicy: 'open' })).toThrow(
      /does not support groupPolicy/,
    );
    expect(() => dwsSettings({ groupPolicy: 'pairing' })).toThrow(
      /does not support groupPolicy/,
    );
    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /does not support privatePolicy "pairing"/,
    );
  });

  it('connects in strict order, admits direct messages once, skips self/group/empty/missing/disallowed with sanitized logs', async () => {
    const { adapter, plane, logs, callOrder, push } = setup();
    await adapter.connect();

    expect(callOrder).toEqual([
      'assertCompatible',
      'assertAuthenticated',
      'lock',
      'register:dws:corp-a',
      'subscribeToIm:direct',
    ]);
    expect(plane.registrations).toEqual([
      { platform: 'dws', accountId: 'corp-a', gen: 1 },
    ]);

    // Valid o2o_all message + duplicate
    push(makeDwsMessage({ eventId: 'e1', messageId: 'm1', content: 'hi one' }));
    push(makeDwsMessage({ eventId: 'e1', messageId: 'm1', content: 'hi one' }));
    // Valid o2o message with missing eventId (falls back to messageId) and empty conversationId (falls back to senderId)
    push(
      makeDwsMessage({
        type: 'user_im_message_receive_o2o',
        eventId: '',
        messageId: 'm2',
        conversationId: '',
        content: 'hi two',
      }),
    );
    // Skipped cases
    push(
      makeDwsMessage({
        eventId: 'e-self',
        senderId: 'ding-self',
        content: 'bot echo',
      }),
    );
    push(
      makeDwsMessage({
        type: 'user_im_message_receive_at',
        eventId: 'e-grp',
        content: 'group hi',
      }),
    );
    push(makeDwsMessage({ eventId: 'e-empty', content: '   ' }));
    push(makeDwsMessage({ eventId: '', messageId: '', content: 'no id' }));
    push(makeDwsMessage({ eventId: 'e-nosender', senderId: '' }));
    push(
      makeDwsMessage({
        eventId: 'e-unauth',
        senderId: 'ding-mallory',
        content: 'unauth message',
      }),
    );
    push(
      makeDwsMessage({
        eventId: 'e-ctrl\nfake',
        senderId: 'ding-bad\rinjected',
        content: 'sneaky',
      }),
    );

    await adapter.tick();
    expect(plane.admitted).toHaveLength(2);
    expect(plane.admitted[0]).toMatchObject({
      platformEventId: 'dws:e1',
      senderId: 'ding-alice',
      chatId: 'cid-1',
      threadId: 'cid-1',
      text: 'hi one',
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'cid-1',
        threadId: 'cid-1',
      },
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
        replyMessageId: 'm1',
      },
    });
    expect(plane.admitted[1]).toMatchObject({
      platformEventId: 'dws:m2',
      chatId: 'ding-alice',
      threadId: 'ding-alice',
      replyContext: {
        conversationId: 'ding-alice',
        senderId: 'ding-alice',
        accountId: 'corp-a',
        replyMessageId: 'm2',
      },
    });

    // Verify skipped cases logged with control characters sanitized
    expect(logs.some((l) => l.includes('skipped self-sent message'))).toBe(
      true,
    );
    expect(logs.some((l) => l.includes('non-direct event e-grp'))).toBe(true);
    expect(logs.some((l) => l.includes('e-empty'))).toBe(true);
    expect(
      logs.some((l) => l.includes('missing or invalid eventId/messageId')),
    ).toBe(true);
    expect(logs.some((l) => l.includes('e-nosender'))).toBe(true);
    expect(logs.some((l) => l.includes('is not allowed'))).toBe(true);
    expect(logs.every((l) => !/[\r\n]/.test(l))).toBe(true);

    // Redelivery after settle is deduped via recent window
    push(makeDwsMessage({ eventId: 'e1', messageId: 'm1', content: 'hi one' }));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(2);

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('validates outbound replyContext, rejects blank text without sending, and classifies failures conservatively', async () => {
    const { adapter, plane, sent, setSendFail } = setup();
    await adapter.connect();

    plane.outbox.push(
      {
        deliveryId: 'd-ok',
        replyContext: {
          conversationId: 'cid-1',
          senderId: 'ding-alice',
          accountId: 'corp-a',
          replyMessageId: 'm1',
        },
        segments: [
          { ordinal: 0, segmentId: 's0', text: 'first reply' },
          { ordinal: 1, segmentId: 's1', text: 'second reply' },
        ],
      },
      {
        deliveryId: 'd-wrong-account',
        replyContext: {
          conversationId: 'cid-1',
          senderId: 'ding-alice',
          accountId: 'corp-other',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'wrong acct' }],
      },
      {
        deliveryId: 'd-disallowed-sender',
        replyContext: {
          conversationId: 'cid-1',
          senderId: 'ding-mallory',
          accountId: 'corp-a',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'unauth' }],
      },
      {
        deliveryId: 'd-blank',
        replyContext: {
          conversationId: 'cid-1',
          senderId: 'ding-alice',
          accountId: 'corp-a',
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: '   \n\t  ' }],
      },
    );

    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['first reply', 'second reply']);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: sent[0]!.idempotencyKey,
        }),
      },
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({
          outcome: 'accepted',
          ordinal: 1,
          providerMessageId: sent[1]!.idempotencyKey,
        }),
      },
      { deliveryId: 'd-wrong-account', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-disallowed-sender', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-blank', receipt: { outcome: 'rejected' } },
    ]);

    // DwsCommandError('not_sent') MUST remain unknown, never rejected!
    setSendFail(new DwsCommandError('ENOENT', 'not_sent'));
    plane.outbox.push({
      deliveryId: 'd-not-sent',
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'try' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-not-sent',
      receipt: { outcome: 'unknown' },
    });

    // Explicit definitive failure -> rejected
    setSendFail(createDwsSendFailure('invalid target', true));
    plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'try' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-def',
      receipt: { outcome: 'rejected' },
    });

    await adapter.disconnect();
  });

  it('stalls on instance-scoped refusals, latches full-table drops, and stops writing/deregistering on lock compromise', async () => {
    const { adapter, plane, logs, push, compromise, getStopCount } = setup();
    await adapter.connect();

    push(makeDwsMessage({ eventId: 's1' }));
    push(makeDwsMessage({ eventId: 's2' }));
    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    await adapter.tick();
    const afterStall = JSON.parse(readFileSync(adapter.stateFile!, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('dws:s2');
    expect(afterStall.pending[0].held).toBe(true);

    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual(['dws:s2']);

    for (let i = 0; i < MANAGED_DWS_PENDING_LIMIT + 3; i++) {
      push(makeDwsMessage({ eventId: `cap-${i}`, messageId: `cap-${i}` }));
    }
    expect(
      logs.filter((l) => l.includes('no durable claim slot')),
    ).toHaveLength(1);

    const beforeCompromise = readFileSync(adapter.stateFile!, 'utf8');
    const registrationsBeforeCompromise = plane.registrations.length;
    compromise();
    expect(getStopCount()).toBe(1);
    push(makeDwsMessage({ eventId: 'after-compromise' }));
    await adapter.tick();
    expect(plane.registrations.length).toBe(registrationsBeforeCompromise);
    await adapter.disconnect();
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile!, 'utf8')).toBe(beforeCompromise);
  });

  it('reconnects direct event stream with backoff after disconnect and clears timer on disconnect()', async () => {
    vi.useFakeTimers();
    try {
      const {
        adapter,
        plane,
        push,
        pushError,
        closeStream,
        getSubscribeCount,
      } = setup({}, { reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200 });
      await adapter.connect();
      expect(getSubscribeCount()).toBe(1);

      // Unexpected stream closure schedules reconnect
      closeStream();
      await vi.advanceTimersByTimeAsync(60);
      expect(getSubscribeCount()).toBe(2);

      // New messages arrive on the reconnected stream
      push(makeDwsMessage({ eventId: 'after-reconnect', content: 'back' }));
      await adapter.tick();
      expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
        'dws:after-reconnect',
      ]);

      // Close again, then disconnect() before backoff fires -> timer cancelled
      closeStream();
      await Promise.resolve();
      await adapter.disconnect();
      await vi.advanceTimersByTimeAsync(500);
      expect(getSubscribeCount()).toBe(2);

      // Non-retryable stream error does not reconnect
      const second = setup(
        {},
        { reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200 },
      );
      await second.adapter.connect();
      second.pushError(new DwsEventProcessError('denied', false));
      second.closeStream();
      await vi.advanceTimersByTimeAsync(500);
      expect(second.getSubscribeCount()).toBe(1);
      await second.adapter.disconnect();
      void pushError;
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains transient orphan-receipt refusals so connect and later deliveries are never starved', async () => {
    const first = setup();
    await first.adapter.connect();
    first.plane.refuseReceipt = { status: 503 };
    first.plane.outbox.push({
      deliveryId: 'd-stuck',
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'stuck' }],
    });
    await first.adapter.tick();
    await first.adapter.disconnect();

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
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'next' }],
    });
    await second.adapter.tick();
    expect(second.sent.map((s) => s.text)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual(['d-next']);

    refuseId = '';
    await second.adapter.tick();
    expect(second.sent.map((s) => s.text)).toEqual(['next']);
    expect(second.plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-next',
      'd-stuck',
    ]);
    await second.adapter.disconnect();
  });

  it('refuses to register or subscribe for direct messages when selfSenderIds cannot be resolved, and reuses persisted selfSenderIds on restart', async () => {
    const blocked = setup(
      { privatePolicy: 'open' },
      { identity: { profile: 'corp-a', selfSenderIds: [] } },
    );
    await expect(blocked.adapter.connect()).rejects.toThrow(/openDingTalkId/);
    expect(blocked.plane.registrations).toHaveLength(0);
    expect(blocked.getSubscribeCount()).toBe(0);
    expect(blocked.getReleasedLocks()).toBe(1);

    // First healthy run persists selfSenderIds under this profile's ledger.
    const healthy = setup(
      { privatePolicy: 'open' },
      { identity: { profile: 'corp-a', selfSenderIds: ['ding-self'] } },
    );
    await healthy.adapter.connect();
    await healthy.adapter.disconnect();

    // Subsequent restart with transient missing selfSenderIds reuses persisted IDs
    // and still filters self-sent reply echoes.
    const resumed = setup(
      { privatePolicy: 'open' },
      { identity: { profile: 'corp-a', selfSenderIds: [] } },
    );
    await resumed.adapter.connect();
    resumed.push(
      makeDwsMessage({
        eventId: 'e-echo',
        senderId: 'ding-self',
        content: 'echoed reply',
      }),
    );
    resumed.push(
      makeDwsMessage({
        eventId: 'e-user',
        senderId: 'ding-alice',
        content: 'real prompt',
      }),
    );
    await resumed.adapter.tick();
    expect(resumed.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'dws:e-user',
    ]);
    await resumed.adapter.disconnect();
  });

  it('shares the same real file lock and ledger between omitted-profile and explicit-profile configs for the same account', async () => {
    const omitted = setup(
      { profile: undefined },
      {
        identity: { profile: 'corp-a', selfSenderIds: ['ding-self'] },
        useRealLock: true,
      },
    );
    await omitted.adapter.connect();
    const omittedStateFile = omitted.adapter.stateFile!;

    // Contender explicitly naming the same resolved profile must hit the same real lock.
    const explicitContender = setup(
      { profile: 'corp-a' },
      {
        identity: { profile: 'corp-a', selfSenderIds: ['ding-self'] },
        useRealLock: true,
      },
    );
    await expect(explicitContender.adapter.connect()).rejects.toThrow(
      /owned by another process/,
    );
    expect(explicitContender.plane.registrations).toHaveLength(0);
    expect(explicitContender.getSubscribeCount()).toBe(0);
    // Calling disconnect() on a contender that never registered must NOT deregister the shared row.
    await explicitContender.adapter.disconnect();
    expect(explicitContender.plane.disconnected).toBe(0);

    // Stage an unsubmitted pending message, stop omitted-profile instance,
    // then restart with explicit profile and confirm pending recovery.
    omitted.push(
      makeDwsMessage({ eventId: 'e-cross-config', content: 'recover me' }),
    );
    await omitted.adapter.disconnect();

    const explicitRecovered = setup(
      { profile: 'corp-a' },
      {
        identity: { profile: 'corp-a', selfSenderIds: ['ding-self'] },
        useRealLock: true,
      },
    );
    await explicitRecovered.adapter.connect();
    expect(explicitRecovered.adapter.stateFile).toBe(omittedStateFile);
    await explicitRecovered.adapter.tick();
    expect(
      explicitRecovered.plane.admitted.map((e) => e.platformEventId),
    ).toEqual(['dws:e-cross-config']);
    await explicitRecovered.adapter.disconnect();
  });

  it('aborts remaining chunks and reports unknown when lock ownership is lost mid-send', async () => {
    const sentChunks: string[] = [];
    const hook: { compromise?: () => void } = {};
    const sender = createManagedDwsSender({
      sendImMessage: async (_target, content) => {
        sentChunks.push(content);
        if (sentChunks.length === 1) {
          hook.compromise!();
        }
      },
    });
    const ctx = setup({}, { sendMessage: sender });
    hook.compromise = ctx.compromise;
    await ctx.adapter.connect();

    ctx.plane.outbox.push({
      deliveryId: 'd-multi-compromise',
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'a'.repeat(24_010) }],
    });
    await ctx.adapter.tick();

    expect(sentChunks).toHaveLength(1);
    expect(sentChunks[0]!.length).toBe(12_000);
    expect(ctx.plane.receipts).toEqual([
      { deliveryId: 'd-multi-compromise', receipt: { outcome: 'unknown' } },
    ]);
    await ctx.adapter.disconnect();
  });

  it('skips subscriptions, retains persisted pending work, and still settles orphan receipts when privatePolicy is disabled', async () => {
    const enabled = setup({ privatePolicy: 'open' });
    await enabled.adapter.connect();
    enabled.push(
      makeDwsMessage({ eventId: 'e-retained', content: 'keep while disabled' }),
    );
    enabled.plane.refuseSubmit = { status: 503 };
    enabled.plane.refuseReceipt = { status: 503 };
    enabled.plane.outbox.push({
      deliveryId: 'd-orphan-disabled',
      replyContext: {
        conversationId: 'cid-1',
        senderId: 'ding-alice',
        accountId: 'corp-a',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'sent before disable' }],
    });
    await enabled.adapter.tick();
    await enabled.adapter.disconnect();

    const disabled = setup(
      { privatePolicy: 'disabled' },
      { identity: { profile: 'corp-a', selfSenderIds: [] } },
    );
    await disabled.adapter.connect();
    expect(disabled.plane.registrations).toEqual([
      { platform: 'dws', accountId: 'corp-a', gen: 1 },
    ]);
    expect(disabled.getSubscribeCount()).toBe(0);
    await disabled.adapter.tick();
    expect(disabled.plane.admitted).toHaveLength(0);
    expect(disabled.plane.receipts).toEqual([
      {
        deliveryId: 'd-orphan-disabled',
        receipt: expect.objectContaining({ outcome: 'accepted' }),
      },
    ]);
    const state = JSON.parse(readFileSync(disabled.adapter.stateFile!, 'utf8'));
    expect(state.recent).toEqual([]);
    expect(state.pending.map((p: { eventId: string }) => p.eventId)).toEqual([
      'dws:e-retained',
    ]);
    await disabled.adapter.disconnect();

    const reenabled = setup({ privatePolicy: 'open' });
    await reenabled.adapter.connect();
    await reenabled.adapter.tick();
    expect(reenabled.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'dws:e-retained',
    ]);
    await reenabled.adapter.disconnect();
  });

  it('disconnects after an in-flight 409 re-registration PUT settles, unless ownership is lost', async () => {
    const run = async (mode: 'in-flight' | 'settled' | 'compromised') => {
      const ctx = setup({ pollInterval: 250 }, { pollLoop: true });
      let registerCalls = 0;
      let onSecondPut!: () => void;
      const secondPutStarted = new Promise<void>((r) => {
        onSecondPut = r;
      });
      let releaseSecondPut!: () => void;
      const secondPutGate = new Promise<void>((r) => {
        releaseSecondPut = r;
      });
      const origRegister = ctx.plane.register.bind(ctx.plane);
      ctx.plane.register = async (req) => {
        registerCalls += 1;
        if (registerCalls === 2) {
          onSecondPut();
          await secondPutGate;
        }
        return origRegister(req);
      };
      let claimCalls = 0;
      const origClaim = ctx.plane.claimDeliveries.bind(ctx.plane);
      ctx.plane.claimDeliveries = async (limit) => {
        claimCalls += 1;
        if (claimCalls === 1) {
          throw Object.assign(new Error('HTTP 409'), {
            status: 409,
            code: 'channel_disconnected',
          });
        }
        return origClaim(limit);
      };

      await ctx.adapter.connect();
      await secondPutStarted;
      if (mode === 'in-flight') {
        const closing = ctx.adapter.disconnect();
        releaseSecondPut();
        await closing;
      } else if (mode === 'settled') {
        releaseSecondPut();
        await new Promise((r) => setTimeout(r, 30));
        await ctx.adapter.disconnect();
      } else {
        ctx.compromise();
        releaseSecondPut();
        await ctx.adapter.disconnect();
      }
      return { registerCalls, disconnected: ctx.plane.disconnected };
    };

    expect(await run('in-flight')).toEqual({
      registerCalls: 2,
      disconnected: 1,
    });
    expect(await run('settled')).toEqual({ registerCalls: 2, disconnected: 1 });
    expect(await run('compromised')).toEqual({
      registerCalls: 2,
      disconnected: 0,
    });
  });

  it('grows reconnect backoff exponentially when subscriptions exit right after ready without delivering a message, and resets after a message', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const ctx = setup(
        {},
        {
          reconnectBaseDelayMs: 8,
          reconnectMaxDelayMs: 64,
          now: () => clock,
        },
      );
      await ctx.adapter.connect();
      expect(ctx.getSubscribeCount()).toBe(1);

      const delays: number[] = [];
      const extractLastDelay = () => {
        const line = [...ctx.logs]
          .reverse()
          .find((l) => l.includes('reconnecting in '));
        const match = line?.match(/reconnecting in (\d+)ms/);
        return match ? Number(match[1]) : -1;
      };

      // Four immediate ready -> exit cycles without messages: 8, 16, 32, 64 ms
      for (const expectedDelay of [8, 16, 32, 64]) {
        ctx.closeStream();
        await Promise.resolve();
        delays.push(extractLastDelay());
        clock += expectedDelay;
        await vi.advanceTimersByTimeAsync(expectedDelay);
      }
      expect(delays).toEqual([8, 16, 32, 64]);
      expect(ctx.getSubscribeCount()).toBe(5);

      // Receive one message -> backoff resets to 8 ms on next disconnect
      ctx.push(makeDwsMessage({ eventId: 'e-healthy', content: 'ok' }));
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(8);

      await ctx.adapter.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors the server retryAfterMs floor and resets backoff after a stable stream close', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const ctx = setup(
        {},
        {
          reconnectBaseDelayMs: 8,
          reconnectMaxDelayMs: 64,
          now: () => clock,
        },
      );
      await ctx.adapter.connect();
      const extractLastDelay = () => {
        const line = [...ctx.logs]
          .reverse()
          .find((l) => l.includes('reconnecting in '));
        const match = line?.match(/reconnecting in (\d+)ms/);
        return match ? Number(match[1]) : -1;
      };

      // Server-supplied retry hint raises the floor above the 8 ms base.
      ctx.pushError(new DwsEventProcessError('rate limited', true, 40));
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(40);
      clock += 40;
      await vi.advanceTimersByTimeAsync(40);
      expect(ctx.getSubscribeCount()).toBe(2);

      // Immediate close again doubles from the base (attempt 1): 8 * 2 = 16 ms.
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(16);
      clock += 16;
      await vi.advanceTimersByTimeAsync(16);
      expect(ctx.getSubscribeCount()).toBe(3);

      // A stream that stayed up for DWS_EVENT_STABLE_RESET_MS resets backoff to 8 ms.
      clock += DWS_EVENT_STABLE_RESET_MS;
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(8);

      await ctx.adapter.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});
