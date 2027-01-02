/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import {
  TELEGRAM_PENDING_UPDATE_RETENTION_MS,
  TELEGRAM_UPDATE_CURSOR_TTL_MS,
  type TelegramUpdate,
  type TelegramUser,
} from './telegram-protocol.js';
import {
  ManagedTelegramAdapter,
  telegramSettings,
  type ManagedTelegramAdapterDeps,
  type TelegramSendFailure,
} from './managed-telegram-adapter.js';
import {
  MANAGED_TELEGRAM_PENDING_LIMIT,
  ManagedTelegramStateStore,
} from './managed-state.js';

const SECRET_PART = 'SUPER_SECRET_BOT_KEY_DO_NOT_LEAK';
const TEST_TOKEN = `987654:${SECRET_PART}`;

const DEFAULT_NOW_MS = 1700000000000;
const DEFAULT_DATE_SEC = Math.floor(DEFAULT_NOW_MS / 1000);

function makeUpdate(
  updateId: number,
  overrides: {
    chatId?: number;
    chatType?: string;
    senderId?: number;
    isBot?: boolean;
    text?: string;
    omitMessage?: boolean;
    messageId?: number;
    date?: number;
  } = {},
): TelegramUpdate {
  if (overrides.omitMessage) {
    return { update_id: updateId };
  }
  return {
    update_id: updateId,
    message: {
      message_id: overrides.messageId ?? updateId * 10 + 1,
      from: {
        id: overrides.senderId ?? 2002,
        is_bot: overrides.isBot ?? false,
        first_name: 'Alice',
      },
      chat: {
        id: overrides.chatId ?? 1001,
        type: overrides.chatType ?? 'private',
      },
      date: overrides.date ?? DEFAULT_DATE_SEC,
      text: 'text' in overrides ? overrides.text : `hello ${updateId}`,
    },
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|tg|a1|w1|.';
  registrations: Array<{ platform: string; accountId: string; gen: number }> =
    [];
  admitted: ManagedInboundEvent[] = [];
  /** Total accepted submitInbound calls, including replays answered by the control plane. */
  submissions = 0;
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  disconnected = 0;
  refuseSubmit?: { status: number; code?: string };
  refuseReceipt?: { status: number; code?: string };
  private readonly admittedInputKeys = new Set<string>();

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
    this.submissions += 1;
    const inputId = `in-${event.platformEventId}`;
    // Mirror the hosted session's replay contract: the admission identity is
    // derived from the platform event, generation, and semantic revision, so a
    // second submission with the same identity is answered as already admitted.
    const key = `${event.accountGeneration}:${event.semanticRevision}:${inputId}`;
    const replayed = this.admittedInputKeys.has(key);
    if (!replayed) {
      this.admittedInputKeys.add(key);
      this.admitted.push(event);
    }
    return { inputId, sessionId: 'sess-1', replayed };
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

describe('ManagedTelegramAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'telegram-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'telegram-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(
    configOverrides: Record<string, unknown> = {},
    setupOpts: {
      destinationKey?: string;
      initialNow?: number;
      plane?: FakeControlPlane;
      lockShouldFail?: boolean;
    } = {},
  ) {
    const plane = setupOpts.plane ?? new FakeControlPlane();
    if (setupOpts.destinationKey !== undefined) {
      plane.destinationKey = setupOpts.destinationKey;
    }
    const sent: Array<{ chatId: string; text: string }> = [];
    const logs: string[] = [];
    const seenOffsets: Array<number | undefined> = [];
    let currentNow = setupOpts.initialNow ?? DEFAULT_NOW_MS;
    let queuedUpdates: TelegramUpdate[] = [];
    let getUpdatesImpl:
      | ((offset?: number) => Promise<TelegramUpdate[]>)
      | undefined;
    let me: TelegramUser = { id: 987654, is_bot: true, username: 'qwen_bot' };
    let triggerCompromise: (() => void) | undefined;
    let sendFail: TelegramSendFailure | undefined;
    let sendSeq = 100;
    let omitProviderMessageId = false;
    let lockReleases = 0;
    let lockShouldFail = setupOpts.lockShouldFail ?? false;
    let getMeCalls = 0;

    const deps: ManagedTelegramAdapterDeps = {
      getMe: async () => {
        getMeCalls += 1;
        return me;
      },
      getUpdates: async (offset) => {
        seenOffsets.push(offset);
        if (getUpdatesImpl) return await getUpdatesImpl(offset);
        return queuedUpdates.filter(
          (u) => offset === undefined || u.update_id >= offset,
        );
      },
      sendMessage: async (chatId, text) => {
        if (sendFail) throw sendFail;
        sent.push({ chatId, text });
        sendSeq += 1;
        return omitProviderMessageId ? {} : { messageId: String(sendSeq) };
      },
      lock: async (_dir, onCompromised) => {
        if (lockShouldFail) {
          throw new Error('lock held by another process');
        }
        triggerCompromise = onCompromised;
        return async () => {
          lockReleases += 1;
        };
      },
      now: () => currentNow,
      log: (line) => logs.push(line),
    };

    const adapter = new ManagedTelegramAdapter({
      name: 'tg',
      cwd,
      config: {
        type: 'telegram',
        token: TEST_TOKEN,
        allowedUsers: ['2002'],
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
      seenOffsets,
      advanceNow: (ms: number) => {
        currentNow += ms;
      },
      nowSec: () => Math.floor(currentNow / 1000),
      setUpdates: (updates: TelegramUpdate[]) => {
        queuedUpdates = updates;
      },
      setGetUpdatesImpl: (
        fn?: (offset?: number) => Promise<TelegramUpdate[]>,
      ) => {
        getUpdatesImpl = fn;
      },
      setMe: (next: TelegramUser) => {
        me = next;
      },
      lockReleases: () => lockReleases,
      getMeCalls: () => getMeCalls,
      setLockShouldFail: (fail: boolean) => {
        lockShouldFail = fail;
      },
      compromise: () => triggerCompromise!(),
      setSendFail: (err?: TelegramSendFailure) => {
        sendFail = err;
      },
      setOmitProviderMessageId: (omit: boolean) => {
        omitProviderMessageId = omit;
      },
    };
  }

  it('validates settings and rejects missing/newline tokens and pairing policy', () => {
    expect(() => telegramSettings({})).toThrow(/requires a token/);
    expect(() => telegramSettings({ token: '   ' })).toThrow(
      /requires a token/,
    );
    expect(() => telegramSettings({ token: '123:abc\n' })).toThrow(
      /requires a token/,
    );
    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /does not support privatePolicy "pairing"/,
    );
    const { logs } = setup({ pollInterval: 10 });
    expect(logs.some((l) => l.includes('pollInterval 10'))).toBe(true);
  });

  it('rejects connect when getMe returns an invalid identity, registers nothing, and releases the lock', async () => {
    const { adapter, plane, setMe, lockReleases } = setup();
    setMe({ id: 0, is_bot: true } as unknown as TelegramUser);
    await expect(adapter.connect()).rejects.toThrow(/invalid bot identity/);
    expect(plane.registrations).toEqual([]);
    expect(lockReleases()).toBe(1);

    setMe({ is_bot: true } as unknown as TelegramUser);
    await expect(adapter.connect()).rejects.toThrow(/invalid bot identity/);
    expect(plane.registrations).toEqual([]);
    expect(lockReleases()).toBe(2);
  });

  it('registers numeric botId (never token), admits private text once, and logs all skipped kinds', async () => {
    const { adapter, plane, logs, seenOffsets, setUpdates } = setup();
    await adapter.connect();
    expect(plane.registrations).toEqual([
      { platform: 'telegram', accountId: '987654', gen: 1 },
    ]);
    expect(adapter.stateFile).not.toContain(SECRET_PART);

    setUpdates([
      makeUpdate(0),
      makeUpdate(1, { isBot: true }),
      makeUpdate(2, { senderId: 987654 }),
      makeUpdate(3, { chatType: 'group', chatId: -1001 }),
      makeUpdate(4, { chatType: 'channel', chatId: -1002 }),
      makeUpdate(5, { text: undefined }),
      makeUpdate(6, { senderId: 9999 }),
      makeUpdate(7, { omitMessage: true }),
    ]);

    await adapter.tick();
    expect(seenOffsets).toEqual([undefined]);
    expect(plane.admitted).toHaveLength(1);
    expect(plane.admitted[0]).toMatchObject({
      accountGeneration: 1,
      platformEventId: 'telegram:1001:1',
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: '1001',
        threadId: '1001',
      },
      senderId: '2002',
      chatId: '1001',
      threadId: '1001',
      text: 'hello 0',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
    });

    expect(logs.some((l) => l.includes('update 1 is from a bot'))).toBe(true);
    expect(logs.some((l) => l.includes('update 2 is from a bot'))).toBe(true);
    expect(logs.some((l) => l.includes('update 3 in group chat'))).toBe(true);
    expect(logs.some((l) => l.includes('update 4 in channel chat'))).toBe(true);
    expect(logs.some((l) => l.includes('update 5 is missing text'))).toBe(true);
    expect(logs.some((l) => l.includes('sender 9999 is not allowed'))).toBe(
      true,
    );
    expect(logs.some((l) => l.includes('update 7 has no message'))).toBe(true);

    // State file never leaks the bot token secret.
    const rawState = readFileSync(adapter.stateFile, 'utf8');
    expect(rawState).not.toContain(SECRET_PART);
    expect(JSON.parse(rawState).lastUpdateId).toBe(7);

    // Next tick polls from lastUpdateId + 1 (8); even if server replays old id 0 it is deduped.
    await adapter.tick();
    expect(seenOffsets).toEqual([undefined, 8]);
    expect(plane.admitted).toHaveLength(1);

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('rolls back lastUpdateId, cursor expiry, and pending when state persistence fails so zero messages are lost', async () => {
    const { adapter, plane, logs, seenOffsets, setUpdates } = setup();
    await adapter.connect();

    setUpdates([makeUpdate(10), makeUpdate(11)]);
    const saveSpy = vi
      .spyOn(ManagedTelegramStateStore.prototype, 'save')
      .mockImplementationOnce(() => {
        throw new Error('disk full', { cause: 'ENOSPC' });
      });

    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(logs.some((l) => l.includes('ENOSPC'))).toBe(true);
    expect(seenOffsets).toEqual([undefined]);

    // Disk recovers: next tick must poll from offset=undefined again and admit both 10 & 11.
    saveSpy.mockRestore();
    await adapter.tick();
    expect(seenOffsets).toEqual([undefined, undefined]);
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:101',
      'telegram:1001:111',
    ]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).lastUpdateId,
    ).toBe(11);
    await adapter.disconnect();
  });

  it('stops consuming updates mid-batch when pending reaches cap and resumes from the last processed update_id', async () => {
    const { adapter, plane, seenOffsets, setUpdates } = setup();
    await adapter.connect();

    // Fail submitInbound transiently so all staged updates remain in pending.
    plane.refuseSubmit = { status: 503 };
    const batch = Array.from(
      { length: MANAGED_TELEGRAM_PENDING_LIMIT + 3 },
      (_, i) => makeUpdate(100 + i),
    );
    setUpdates(batch);

    await adapter.tick();
    const afterCap = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterCap.pending).toHaveLength(MANAGED_TELEGRAM_PENDING_LIMIT);
    expect(afterCap.lastUpdateId).toBe(
      100 + MANAGED_TELEGRAM_PENDING_LIMIT - 1,
    );

    // While pending is full, getUpdates must not be called at all.
    const callsBefore = seenOffsets.length;
    await adapter.tick();
    expect(seenOffsets.length).toBe(callsBefore);

    // Once submitInbound recovers, pending drains and the remaining 3 updates are fetched from lastUpdateId + 1.
    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBe(100 + MANAGED_TELEGRAM_PENDING_LIMIT);
    expect(plane.admitted).toHaveLength(MANAGED_TELEGRAM_PENDING_LIMIT + 3);
    expect(plane.admitted.at(-1)?.platformEventId).toBe(
      `telegram:1001:${(100 + MANAGED_TELEGRAM_PENDING_LIMIT + 2) * 10 + 1}`,
    );
    await adapter.disconnect();
  });

  it('stalls on repeated instance-scoped refusals, pauses polling, and resets on fresh admission', async () => {
    const { adapter, plane, seenOffsets, setUpdates } = setup();
    await adapter.connect();

    setUpdates([makeUpdate(20), makeUpdate(21)]);
    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    await adapter.tick();
    const afterStall = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('telegram:1001:211');
    expect(afterStall.pending[0].held).toBe(true);

    // While stalled, polling is paused (getUpdates not called).
    const callsBefore = seenOffsets.length;
    await adapter.tick();
    expect(seenOffsets.length).toBe(callsBefore);

    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:211',
    ]);
    const afterRecover = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterRecover.pending).toEqual([]);
    expect(afterRecover.instanceRefusals).toBe(0);
    await adapter.disconnect();
  });

  it('sends claimed segments with Telegram message_id, classifies definitive vs unknown failures, and replays orphans', async () => {
    const { adapter, plane, sent, setSendFail, setOmitProviderMessageId } =
      setup();
    await adapter.connect();

    plane.outbox.push({
      deliveryId: 'd-ok',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
      segments: [
        { ordinal: 0, segmentId: 's0', text: 'first' },
        { ordinal: 1, segmentId: 's1', text: 'second' },
      ],
    });
    plane.outbox.push({
      deliveryId: 'd-bad-chat',
      replyContext: { chatId: '../evil', senderId: '2002', botId: '987654' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    plane.outbox.push({
      deliveryId: 'd-disallowed',
      replyContext: { chatId: '1001', senderId: '9999', botId: '987654' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    plane.outbox.push({
      deliveryId: 'd-wrong-bot',
      replyContext: { chatId: '1001', senderId: '2002', botId: '111' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'wrong bot' }],
    });
    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['first', 'second']);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-ok',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '101',
          acceptedAt: 1700000000000,
        },
      },
      {
        deliveryId: 'd-ok',
        receipt: {
          outcome: 'accepted',
          ordinal: 1,
          providerMessageId: '102',
          acceptedAt: 1700000000000,
        },
      },
      { deliveryId: 'd-bad-chat', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-disallowed', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-wrong-bot', receipt: { outcome: 'rejected' } },
    ]);

    // Falls back to prepared UUID when provider returns no messageId.
    setOmitProviderMessageId(true);
    plane.outbox.push({
      deliveryId: 'd-fallback-id',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'fallback' }],
    });
    await adapter.tick();
    const fallbackReceipt = plane.receipts.at(-1)?.receipt;
    expect(fallbackReceipt?.outcome).toBe('accepted');
    if (fallbackReceipt?.outcome === 'accepted') {
      expect(fallbackReceipt.providerMessageId.length).toBeGreaterThan(0);
    }
    setOmitProviderMessageId(false);

    // Definitive failure -> rejected; non-definitive failure -> unknown.
    setSendFail(Object.assign(new Error('403'), { definitive: true }));
    plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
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
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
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
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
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

  it('stops writing immediately and does not deregister shared row on lock compromise', async () => {
    const { adapter, plane, setGetUpdatesImpl, compromise } = setup();
    await adapter.connect();
    const beforeCompromise = readFileSync(adapter.stateFile, 'utf8');

    setGetUpdatesImpl(async () => {
      // Lock lost while getUpdates is in flight.
      compromise();
      return [makeUpdate(50)];
    });

    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(beforeCompromise);
  });

  it('contains a transient orphan-receipt refusal so connect and newer deliveries are never starved', async () => {
    const first = setup();
    await first.adapter.connect();
    first.plane.refuseReceipt = { status: 503 };
    first.plane.outbox.push({
      deliveryId: 'd-stuck',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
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
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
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

  it('expires the persisted update cursor after a week of inactivity during continuous running with in-batch dedupe and rollback', async () => {
    const { adapter, plane, seenOffsets, advanceNow, setUpdates, nowSec } =
      setup();
    await adapter.connect();

    setUpdates([makeUpdate(900, { date: nowSec() })]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:9001',
    ]);
    const initialState = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(initialState.lastUpdateId).toBe(900);
    expect(initialState.lastUpdateExpiresAt).toBe(
      DEFAULT_NOW_MS + TELEGRAM_UPDATE_CURSOR_TTL_MS,
    );

    // Empty polls after 6 days must keep using 901 and must NOT extend expiry.
    setUpdates([]);
    advanceNow(6 * 24 * 60 * 60 * 1000);
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBe(901);

    // After 8 days total idle, Telegram resets update_ids to smaller values (40, 41).
    advanceNow(2 * 24 * 60 * 60 * 1000);
    setUpdates([
      makeUpdate(40, { date: nowSec() }),
      makeUpdate(40, { date: nowSec() }),
      makeUpdate(41, { date: nowSec() }),
    ]);

    // Simulate persist failure on the first post-expiry poll: cursor rolls back so next tick retries from undefined.
    const saveSpy = vi
      .spyOn(ManagedTelegramStateStore.prototype, 'save')
      .mockImplementationOnce(() => {
        throw new Error('disk full', { cause: 'ENOSPC' });
      });
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBeUndefined();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:9001',
    ]);

    // Disk recovers: next tick still polls with offset=undefined, accepts 40 & 41, and dedupes duplicate 40 in-batch.
    saveSpy.mockRestore();
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBeUndefined();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:9001',
      'telegram:1001:401',
      'telegram:1001:411',
    ]);
    const postReset = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(postReset.lastUpdateId).toBe(41);
    // The local dedupe record must survive the cursor reset.
    expect(postReset.recent).toContain('telegram:1001:9001');

    // Redelivering the pre-reset message 9001 under a fresh update_id must be
    // dropped locally without reaching the control plane again.
    setUpdates([makeUpdate(42, { messageId: 9001, date: nowSec() })]);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(3);
    expect(plane.submissions).toBe(3);

    // Subsequent poll uses the new epoch cursor (43).
    setUpdates([]);
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBe(43);
    await adapter.disconnect();
  });

  it('admits reused post-idle update_ids as distinct inputs under one control plane and still dedupes a redelivered message', async () => {
    const startMs = DEFAULT_NOW_MS;
    const sharedPlane = new FakeControlPlane();
    const first = setup({}, { initialNow: startMs, plane: sharedPlane });
    await first.adapter.connect();
    // Two messages admitted before the idle gap.
    first.setUpdates([
      makeUpdate(40000040, {
        messageId: 40000040,
        date: first.nowSec(),
        text: 'old one',
      }),
      makeUpdate(40000900, {
        messageId: 40000900,
        date: first.nowSec(),
        text: 'old two',
      }),
    ]);
    await first.adapter.tick();
    expect(sharedPlane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:40000040',
      'telegram:1001:40000900',
    ]);
    await first.adapter.disconnect();

    // Eight days later Telegram re-randomizes update_ids: the first NEW message
    // reuses 40000040, which the previous epoch already consumed. Keeping the
    // same control plane proves the third message is admitted rather than
    // answered as a replay.
    const eightDaysLater = startMs + 8 * 24 * 60 * 60 * 1000;
    const second = setup(
      {},
      { initialNow: eightDaysLater, plane: sharedPlane },
    );
    await second.adapter.connect();
    second.setUpdates([
      makeUpdate(40000040, {
        messageId: 40000045,
        date: second.nowSec(),
        text: 'new three',
      }),
      makeUpdate(40000041, {
        messageId: 40000046,
        date: second.nowSec(),
        text: 'new four',
      }),
    ]);
    await second.adapter.tick();
    expect(sharedPlane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:40000040',
      'telegram:1001:40000900',
      'telegram:1001:40000045',
      'telegram:1001:40000046',
    ]);
    expect(second.seenOffsets).toEqual([undefined]);

    // Redelivering the same physical message (same chat + message_id) under a
    // new update_id must still dedupe to a single admission.
    second.setUpdates([
      makeUpdate(40000042, {
        messageId: 40000046,
        date: second.nowSec(),
        text: 'new four',
      }),
    ]);
    await second.adapter.tick();
    expect(sharedPlane.admitted).toHaveLength(4);
    expect(sharedPlane.submissions).toBe(4);
    await second.adapter.disconnect();
  });

  it('anchors cursor expiry to the server message time so a backlogged update expires on Telegram schedule', async () => {
    const HOUR = 60 * 60 * 1000;
    const startMs = DEFAULT_NOW_MS;
    const { adapter, plane, seenOffsets, advanceNow, setUpdates } = setup(
      {},
      { initialNow: startMs },
    );
    await adapter.connect();

    // Message sent at hour 0, but only pulled at hour 20 while still inside
    // Telegram's 24-hour pending-update retention window.
    advanceNow(20 * HOUR);
    setUpdates([
      makeUpdate(60000900, {
        messageId: 60000900,
        date: Math.floor(startMs / 1000),
      }),
    ]);
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:60000900',
    ]);
    const afterBacklog = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    // Expiry is anchored to hour 0 + 7 days, not hour 20 + 7 days.
    expect(afterBacklog.lastUpdateExpiresAt).toBe(
      startMs + TELEGRAM_UPDATE_CURSOR_TTL_MS,
    );

    // Hour 169: Telegram has re-randomized update_ids and a new message arrives.
    advanceNow(149 * HOUR);
    setUpdates([
      makeUpdate(40000040, {
        messageId: 40000040,
        date: Math.floor((startMs + 169 * HOUR) / 1000),
      }),
    ]);
    await adapter.tick();
    expect(seenOffsets.at(-1)).toBeUndefined();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:60000900',
      'telegram:1001:40000040',
    ]);
    await adapter.disconnect();
  });

  it('bounds an undated update anchor to the 24-hour pending retention floor', async () => {
    const { adapter, setUpdates } = setup();
    await adapter.connect();
    // An update without a server `date` falls back to assuming the full
    // 24-hour retention window elapsed since the server sent it.
    setUpdates([makeUpdate(700, { messageId: 700, date: 0 })]);
    await adapter.tick();
    const state = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(state.lastUpdateExpiresAt).toBe(
      DEFAULT_NOW_MS -
        TELEGRAM_PENDING_UPDATE_RETENTION_MS +
        TELEGRAM_UPDATE_CURSOR_TTL_MS,
    );
    await adapter.disconnect();
  });

  it('ignores a structurally invalid sibling ledger as a cursor source and logs a diagnostic', async () => {
    const { adapter, plane, logs, seenOffsets, setUpdates } = setup(
      {},
      { destinationKey: 'cp|t1|tg|a1|w1|.' },
    );

    // A sibling registration ledger that fails schema validation (only a cursor
    // pair, no required arrays) must not contribute its lastUpdateId.
    const sibling = new ManagedTelegramStateStore(
      'tg',
      cwd,
      '987654',
      'cp|t1|other|a1|w1|.',
    );
    mkdirSync(dirname(sibling.file), { recursive: true });
    writeFileSync(
      sibling.file,
      JSON.stringify({
        lastUpdateId: 80,
        lastUpdateExpiresAt: DEFAULT_NOW_MS + 24 * 60 * 60 * 1000,
      }),
    );

    await adapter.connect();
    expect(
      logs.some((l) => l.includes('ignored 1 invalid sibling ledger')),
    ).toBe(true);

    // All four queued updates must be admitted (the bogus cursor 80 is ignored).
    setUpdates([
      makeUpdate(78, { messageId: 78 }),
      makeUpdate(79, { messageId: 79 }),
      makeUpdate(80, { messageId: 80 }),
      makeUpdate(81, { messageId: 81 }),
    ]);
    await adapter.tick();
    expect(seenOffsets).toEqual([undefined]);
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:78',
      'telegram:1001:79',
      'telegram:1001:80',
      'telegram:1001:81',
    ]);
    await adapter.disconnect();
  });

  it('prevents cross-registration duplicate consumption under the same entry lock while isolating pending and outbound ledgers', async () => {
    const queue = [makeUpdate(77)];

    // Registration A consumes update 77 and disconnects before its next poll (77 still unconfirmed on Telegram).
    const regA = setup(
      {},
      { destinationKey: 'cp|t1|tg-a|a1|w1|.', initialNow: 1700000000000 },
    );
    await regA.adapter.connect();
    regA.setGetUpdatesImpl(async (offset) =>
      queue.filter((u) => offset === undefined || u.update_id >= offset),
    );
    regA.plane.refuseReceipt = { status: 503 };
    regA.plane.outbox.push({
      deliveryId: 'd-a-only',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'reply-a' }],
    });
    await regA.adapter.tick();
    expect(regA.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:771',
    ]);
    await regA.adapter.disconnect();

    // Update 78 arrives while switching to registration B (--channel-id tg-b).
    queue.push(makeUpdate(78));
    const regB = setup(
      {},
      { destinationKey: 'cp|t1|tg-b|a1|w1|.', initialNow: 1700000005000 },
    );
    await regB.adapter.connect();
    // Simulate a server that ignores offset and returns both 77 and 78: B must still request 78, skip 77, and admit only 78.
    regB.setGetUpdatesImpl(async () => [...queue]);
    await regB.adapter.tick();
    expect(regB.seenOffsets).toEqual([78]);
    expect(regB.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:781',
    ]);
    // A's unsettled outbound receipt must NOT leak into B's control plane.
    expect(regB.plane.receipts).toEqual([]);
    await regB.adapter.disconnect();

    // Switching back to A adopts B's newer cursor 78 so A does not re-consume 78.
    const regAResumed = setup(
      {},
      { destinationKey: 'cp|t1|tg-a|a1|w1|.', initialNow: 1700000010000 },
    );
    await regAResumed.adapter.connect();
    regAResumed.setGetUpdatesImpl(async () => [...queue]);
    await regAResumed.adapter.tick();
    expect(regAResumed.seenOffsets).toEqual([79]);
    expect(regAResumed.plane.admitted).toEqual([]);
    // A still replays its own isolated orphan receipt once the transient fault clears.
    expect(regAResumed.plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-a-only',
    ]);
    await regAResumed.adapter.disconnect();
  });

  it('keeps the later cursor expiry when a newer update carries an earlier send time across chats (A → B → A)', async () => {
    const startMs = DEFAULT_NOW_MS;
    const queue: TelegramUpdate[] = [];

    // A processes update 77 sent at time t.
    const regA = setup(
      {},
      { destinationKey: 'cp|t1|tg-a|a1|w1|.', initialNow: startMs },
    );
    await regA.adapter.connect();
    regA.setGetUpdatesImpl(async (offset) =>
      queue.filter((u) => offset === undefined || u.update_id >= offset),
    );
    queue.push(
      makeUpdate(77, {
        chatId: 1001,
        messageId: 77,
        date: Math.floor(startMs / 1000),
        text: 'chat-a',
      }),
    );
    await regA.adapter.tick();
    expect(regA.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:77',
    ]);
    await regA.adapter.disconnect();

    // B adopts 77 and processes update 78 from another chat whose send time is
    // three seconds earlier than 77's.
    const regB = setup(
      {},
      { destinationKey: 'cp|t1|tg-b|a1|w1|.', initialNow: startMs + 1000 },
    );
    await regB.adapter.connect();
    regB.setGetUpdatesImpl(async (offset) =>
      queue.filter((u) => offset === undefined || u.update_id >= offset),
    );
    queue.push(
      makeUpdate(78, {
        chatId: 2002,
        messageId: 78,
        date: Math.floor(startMs / 1000) - 3,
        text: 'chat-b',
      }),
    );
    await regB.adapter.tick();
    expect(regB.plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:2002:78',
    ]);
    // B's expiry must not shrink below the expiry of the cursor it advanced.
    const bState = JSON.parse(readFileSync(regB.adapter.stateFile, 'utf8'));
    expect(bState.lastUpdateId).toBe(78);
    expect(bState.lastUpdateExpiresAt).toBe(
      startMs + TELEGRAM_UPDATE_CURSOR_TTL_MS,
    );
    await regB.adapter.disconnect();

    // A restarts: B's larger 78 wins the tie on equal expiry, so A continues
    // from 79 and never re-consumes 78.
    const regAResumed = setup(
      {},
      { destinationKey: 'cp|t1|tg-a|a1|w1|.', initialNow: startMs + 5000 },
    );
    await regAResumed.adapter.connect();
    regAResumed.setGetUpdatesImpl(async () => [...queue]);
    await regAResumed.adapter.tick();
    expect(regAResumed.seenOffsets).toEqual([79]);
    expect(regAResumed.plane.admitted).toEqual([]);
    await regAResumed.adapter.disconnect();
  });

  it('skips malformed updates with from: null via the missing-sender branch without blocking sibling updates or pullOutbox', async () => {
    const { adapter, plane, sent, logs, setUpdates } = setup();
    await adapter.connect();

    const withNullFrom = {
      update_id: 31,
      message: {
        message_id: 310,
        from: null,
        chat: { id: 1001, type: 'private' },
        text: 'ghost sender',
      },
    } as unknown as TelegramUpdate;

    setUpdates([makeUpdate(30), withNullFrom, makeUpdate(32)]);
    plane.outbox.push({
      deliveryId: 'd-alongside-null',
      replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'still delivered' }],
    });

    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:301',
      'telegram:1001:321',
    ]);
    expect(logs.some((l) => l.includes('update 31 is missing senderId'))).toBe(
      true,
    );
    expect(sent).toEqual([{ chatId: '1001', text: 'still delivered' }]);
    expect(plane.receipts.map((r) => r.deliveryId)).toEqual([
      'd-alongside-null',
    ]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).lastUpdateId,
    ).toBe(32);
    await adapter.disconnect();
  });

  it('rejects a start while another process holds the lock and retries cleanly once it clears', async () => {
    const { adapter, plane, getMeCalls, setLockShouldFail } = setup(
      {},
      { lockShouldFail: true },
    );
    await expect(adapter.connect()).rejects.toThrow(/owned by another process/);
    expect(getMeCalls()).toBe(0);
    expect(plane.registrations).toEqual([]);

    setLockShouldFail(false);
    await adapter.connect();
    expect(getMeCalls()).toBe(1);
    expect(plane.registrations).toHaveLength(1);
    await adapter.disconnect();
  });

  it('keeps the cursor, redacts tokens, and retries the same offset when getUpdates fails', async () => {
    const { adapter, logs, seenOffsets, setUpdates, setGetUpdatesImpl } =
      setup();
    await adapter.connect();
    setUpdates([makeUpdate(50)]);
    await adapter.tick();
    expect(seenOffsets).toEqual([undefined]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).lastUpdateId,
    ).toBe(50);

    setGetUpdatesImpl(async () => {
      throw new Error(`getUpdates exploded for ${TEST_TOKEN}`);
    });
    await adapter.tick();
    expect(logs.some((l) => l.includes('[REDACTED]'))).toBe(true);
    expect(logs.some((l) => l.includes(SECRET_PART))).toBe(false);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).lastUpdateId,
    ).toBe(50);

    setGetUpdatesImpl(undefined);
    setUpdates([makeUpdate(50), makeUpdate(51)]);
    await adapter.tick();
    expect(seenOffsets).toEqual([undefined, 51, 51]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).lastUpdateId,
    ).toBe(51);
    await adapter.disconnect();
  });

  it('clamps a future-dated update anchor to now when computing cursor expiry', async () => {
    const { adapter, setUpdates, nowSec } = setup();
    await adapter.connect();
    setUpdates([makeUpdate(500, { date: nowSec() + 3600 })]);
    await adapter.tick();
    const state = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(state.lastUpdateExpiresAt).toBe(
      DEFAULT_NOW_MS + TELEGRAM_UPDATE_CURSOR_TTL_MS,
    );
    await adapter.disconnect();
  });

  it('skips top-level malformed updates beside a valid update without corrupting the cursor', async () => {
    const { adapter, plane, logs, setUpdates } = setup();
    await adapter.connect();

    setUpdates([
      makeUpdate(40),
      null,
      { update_id: '41' },
      makeUpdate(42),
    ] as unknown as TelegramUpdate[]);
    await adapter.tick();

    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'telegram:1001:401',
      'telegram:1001:421',
    ]);
    expect(
      logs.filter((l) => l.includes('received a malformed update; skipped')),
    ).toHaveLength(2);
    const state = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(state.lastUpdateId).toBe(42);
    expect(Number.isSafeInteger(state.lastUpdateId)).toBe(true);
    await adapter.disconnect();
  });
});
