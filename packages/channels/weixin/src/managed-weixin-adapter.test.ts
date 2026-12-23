/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { WeixinApiError } from './api.js';
import { getContextToken } from './monitor.js';
import {
  MessageItemType,
  MessageType,
  type GetUpdatesResp,
  type WeixinMessage,
} from './types.js';
import {
  ManagedWeixinAdapter,
  weixinSettings,
  type ManagedWeixinAdapterDeps,
  type WeixinSendFailure,
} from './managed-weixin-adapter.js';
import {
  CONTEXT_TOKEN_LIMIT,
  MANAGED_WEIXIN_PENDING_LIMIT,
  ManagedWeixinStateStore,
} from './managed-state.js';

function makeUserMessage(
  id: number | undefined,
  overrides: Partial<WeixinMessage> & { text?: string } = {},
): WeixinMessage {
  const { text = `hello ${String(id ?? 'anon')}`, ...rest } = overrides;
  return {
    message_id: id,
    from_user_id: 'wx_alice@im.wechat',
    message_type: MessageType.USER,
    context_token: `ctx-${String(id ?? 'default')}`,
    item_list:
      text === '' ? [] : [{ type: MessageItemType.TEXT, text_item: { text } }],
    ...rest,
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|wx|a1|w1|.';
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

describe('ManagedWeixinAdapter', () => {
  let prevHome: string | undefined;
  let prevWeixinDir: string | undefined;
  let qwenHome: string;
  let weixinStateDir: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    prevWeixinDir = process.env['WEIXIN_STATE_DIR'];
    qwenHome = mkdtempSync(join(tmpdir(), 'weixin-adapter-home-'));
    weixinStateDir = mkdtempSync(join(tmpdir(), 'weixin-legacy-state-'));
    cwd = mkdtempSync(join(tmpdir(), 'weixin-adapter-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
    process.env['WEIXIN_STATE_DIR'] = weixinStateDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    if (prevWeixinDir === undefined) delete process.env['WEIXIN_STATE_DIR'];
    else process.env['WEIXIN_STATE_DIR'] = prevWeixinDir;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(weixinStateDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(
    configOverrides: Record<string, unknown> = {},
    storedAccount: AccountData | null = {
      token: 'super-secret-ilink-token-xyz',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'bot-account@im.bot',
      savedAt: '2026-12-20T00:00:00.000Z',
    },
  ) {
    const plane = new FakeControlPlane();
    const sent: Array<{
      toUserId: string;
      text: string;
      messageId: string;
      contextToken: string;
    }> = [];
    const pollCursors: string[] = [];
    const logs: string[] = [];
    let pollHandler: (
      cursor: string,
      signal?: AbortSignal,
    ) => Promise<GetUpdatesResp> = async (cursor) => ({
      ret: 0,
      msgs: [],
      get_updates_buf: cursor,
    });
    let triggerCompromise: (() => void) | undefined;
    let sendFail: WeixinSendFailure | undefined;

    const deps: ManagedWeixinAdapterDeps = {
      getUpdates: async (cursor, signal) => {
        pollCursors.push(cursor);
        return pollHandler(cursor, signal);
      },
      sendMessage: async (toUserId, text, messageId, contextToken) => {
        if (sendFail) throw sendFail;
        sent.push({ toUserId, text, messageId, contextToken });
      },
      lock: async (_dir, onCompromised) => {
        triggerCompromise = onCompromised;
        return async () => {};
      },
      loadAccount: () => storedAccount,
      now: () => 1700000000000,
      log: (line) => logs.push(line),
    };

    const adapter = new ManagedWeixinAdapter({
      name: 'wx-main',
      cwd,
      config: {
        type: 'weixin',
        allowedUsers: ['wx_alice@im.wechat'],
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
      pollCursors,
      logs,
      setPollHandler: (
        fn: (cursor: string, signal?: AbortSignal) => Promise<GetUpdatesResp>,
      ) => {
        pollHandler = fn;
      },
      compromise: () => triggerCompromise!(),
      setSendFail: (err?: WeixinSendFailure) => {
        sendFail = err;
      },
    };
  }

  it('validates settings from stored account or explicit token and enforces a stable non-secret userId', () => {
    expect(() => weixinSettings({}, () => null)).toThrow(
      /qwen channel configure-weixin/,
    );
    expect(() => weixinSettings({ token: 'bad\ntoken' }, () => null)).toThrow(
      /valid token/,
    );
    expect(() =>
      weixinSettings(
        {
          token: 'ok-token',
          userId: 'bot@im.bot',
          baseUrl: 'ftp://evil.invalid',
        },
        () => null,
      ),
    ).toThrow(/baseUrl/);
    expect(() =>
      weixinSettings(
        {
          token: 'ok-token',
          userId: 'bot@im.bot',
          baseUrl: 'https://user:pass@example.com',
        },
        () => null,
      ),
    ).toThrow(/baseUrl/);
    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /does not support privatePolicy "pairing"/,
    );

    const secret = 'plaintext-secret-token-never-expose';
    // Explicit token without userId is refused so token rotation cannot break channel identity.
    expect(() => weixinSettings({ token: secret }, () => null)).toThrow(
      /stable non-secret "userId"/,
    );
    // Stored account missing userId (and no config.userId) is refused.
    expect(() =>
      weixinSettings({}, () => ({
        token: secret,
        baseUrl: 'https://ilinkai.weixin.qq.com',
        savedAt: '2026-12-20T00:00:00.000Z',
      })),
    ).toThrow(/missing a stable non-secret userId/);
    // Even if stored userId mistakenly equals token, it is refused rather than leaking token.
    expect(() =>
      weixinSettings({}, () => ({
        token: secret,
        baseUrl: 'https://ilinkai.weixin.qq.com',
        userId: secret,
        savedAt: '2026-12-20T00:00:00.000Z',
      })),
    ).toThrow(/missing a stable non-secret userId/);

    // Explicit token + stable userId keeps accountId constant across token rotations.
    const explicit1 = weixinSettings(
      { token: 'token-v1', userId: 'bot-stable@im.bot' },
      () => null,
    );
    const explicit2 = weixinSettings(
      { token: 'token-v2', userId: 'bot-stable@im.bot' },
      () => null,
    );
    expect(explicit1.accountId).toBe('bot-stable@im.bot');
    expect(explicit2.accountId).toBe('bot-stable@im.bot');

    // Stored account with valid userId uses userId and respects explicit baseUrl override.
    const loaded = weixinSettings(
      { baseUrl: 'http://127.0.0.1:9999/' },
      () => ({
        token: secret,
        baseUrl: 'https://ilinkai.weixin.qq.com',
        userId: 'bot-1@im.bot',
        savedAt: '2026-12-20T00:00:00.000Z',
      }),
    );
    expect(loaded.accountId).toBe('bot-1@im.bot');
    expect(loaded.baseUrl).toBe('http://127.0.0.1:9999');
  });

  it('polls, admits valid user messages once, skips invalid/disallowed, and never touches Legacy cursor.txt or contextTokens Map', async () => {
    const secret = 'secret-token-never-in-logs-or-disk';
    const { adapter, plane, logs, setPollHandler } = setup(
      {},
      {
        token: secret,
        baseUrl: 'https://ilinkai.weixin.qq.com',
        userId: 'bot-stable@im.bot',
        savedAt: '2026-12-20T00:00:00.000Z',
      },
    );
    await adapter.connect();
    expect(plane.registrations).toEqual([
      {
        platform: 'weixin',
        accountId: 'bot-stable@im.bot',
        gen: 1,
      },
    ]);
    expect(plane.registrations[0]?.accountId).not.toContain(secret);
    expect(adapter.stateFile).not.toContain(secret);

    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-2',
      msgs: [
        makeUserMessage(101, { text: 'first hello', context_token: 'ctx-101' }),
        makeUserMessage(101, { text: 'duplicate', context_token: 'ctx-101' }),
        // Bot echo message -> ignored silently.
        {
          ...makeUserMessage(102),
          message_type: MessageType.BOT,
        },
        // Disallowed sender -> skipped without polluting contextTokens.
        makeUserMessage(103, {
          from_user_id: 'wx_mallory@im.wechat',
          context_token: 'ctx-mallory',
        }),
        // Media without text -> skipped.
        {
          message_id: 104,
          from_user_id: 'wx_alice@im.wechat',
          message_type: MessageType.USER,
          context_token: 'ctx-104',
          item_list: [
            {
              type: MessageItemType.IMAGE,
              image_item: {
                media: { encrypt_query_param: 'p', aes_key: 'k' },
              },
            },
          ],
        },
        // Missing message_id -> skipped visibly.
        makeUserMessage(undefined, { text: 'no id' }),
      ],
    }));

    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    expect(plane.admitted[0]?.platformEventId).toBe('weixin:101');
    expect(plane.admitted[0]?.text).toBe('first hello');
    expect(plane.admitted[0]?.replyContext).toEqual({
      toUserId: 'wx_alice@im.wechat',
      contextToken: 'ctx-101',
    });

    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(persisted.cursor).toBe('buf-2');
    // Alice's context_token was refreshed by msg 104 (allowed user), Mallory was NOT cached.
    expect(persisted.contextTokens['wx_alice@im.wechat']).toBe('ctx-104');
    expect(persisted.contextTokens['wx_mallory@im.wechat']).toBeUndefined();
    expect(readFileSync(adapter.stateFile, 'utf8')).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret);
    expect(
      logs.some((l) =>
        l.includes('sender wx_mallory@im.wechat is not allowed'),
      ),
    ).toBe(true);
    expect(logs.some((l) => l.includes('message 104 has no text'))).toBe(true);
    expect(logs.some((l) => l.includes('missing a valid message_id'))).toBe(
      true,
    );

    // Legacy cursor.txt and in-memory contextTokens Map remain completely untouched.
    expect(existsSync(join(weixinStateDir, 'cursor.txt'))).toBe(false);
    expect(getContextToken('wx_alice@im.wechat')).toBeUndefined();

    // Redelivery of message 101 is deduped via recent window without clobbering newer context_token.
    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-2',
      msgs: [
        makeUserMessage(101, {
          text: 'redelivered stale',
          context_token: 'ctx-stale-101',
        }),
        makeUserMessage('bad\nid' as unknown as number, {
          text: 'control char id',
          context_token: 'ctx-bad-id',
        }),
      ],
    }));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    const afterRedelivery = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterRedelivery.contextTokens['wx_alice@im.wechat']).toBe('ctx-104');

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('skips messages missing context_token when no cached token exists for the user', async () => {
    const { adapter, plane, logs, setPollHandler } = setup();
    await adapter.connect();
    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-no-ctx',
      msgs: [
        makeUserMessage(201, {
          text: 'hello without ctx',
          context_token: undefined,
        }),
      ],
    }));

    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(logs.some((l) => l.includes('has no context_token'))).toBe(true);
    await adapter.disconnect();
  });

  it('persists context_token across restarts, prefers latest token on send, and falls back to replyContext snapshot after eviction', async () => {
    const first = setup({ privatePolicy: 'open' });
    await first.adapter.connect();
    first.setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-1',
      msgs: [
        makeUserMessage(1, {
          from_user_id: 'wx_alice@im.wechat',
          text: 'hi',
          context_token: 'ctx-old',
        }),
      ],
    }));
    await first.adapter.tick();
    await first.adapter.disconnect();

    // Restart: state loads persisted cursor & contextTokens.
    const second = setup({ privatePolicy: 'open' });
    await second.adapter.connect();
    second.setPollHandler(async (cursor) => {
      expect(cursor).toBe('buf-1');
      return {
        ret: 0,
        get_updates_buf: 'buf-2',
        msgs: [
          makeUserMessage(2, {
            from_user_id: 'wx_alice@im.wechat',
            text: 'follow up',
            context_token: 'ctx-fresh',
          }),
        ],
      };
    });
    second.plane.outbox.push({
      deliveryId: 'd-prefer-latest',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-old',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'reply 1' }],
    });
    await second.adapter.tick();
    expect(second.sent[0]).toEqual(
      expect.objectContaining({
        toUserId: 'wx_alice@im.wechat',
        text: 'reply 1',
        contextToken: 'ctx-fresh',
      }),
    );

    // Evict Alice from bounded contextTokens by inserting CONTEXT_TOKEN_LIMIT other users.
    second.setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-evict',
      msgs: Array.from({ length: CONTEXT_TOKEN_LIMIT }, (_, i) => ({
        message_id: 1000 + i,
        from_user_id: `wx_other_${i}@im.wechat`,
        message_type: MessageType.USER,
        context_token: `ctx-other-${i}`,
        item_list: [], // no text -> updates contextTokens without filling pending
      })),
    }));
    await second.adapter.tick();

    const afterEvict = JSON.parse(
      readFileSync(second.adapter.stateFile, 'utf8'),
    );
    expect(Object.keys(afterEvict.contextTokens)).toHaveLength(
      CONTEXT_TOKEN_LIMIT,
    );
    expect(afterEvict.contextTokens['wx_alice@im.wechat']).toBeUndefined();

    // Outbound delivery still succeeds by falling back to replyContext.contextToken.
    second.setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-evict',
      msgs: [],
    }));
    second.plane.outbox.push({
      deliveryId: 'd-snapshot-fallback',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-snapshot-fallback',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'reply 2' }],
    });
    // Missing both cache and snapshot rejects the delivery cleanly.
    second.plane.outbox.push({
      deliveryId: 'd-missing-token',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: '',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    await second.adapter.tick();
    expect(second.sent[1]).toEqual(
      expect.objectContaining({
        toUserId: 'wx_alice@im.wechat',
        text: 'reply 2',
        contextToken: 'ctx-snapshot-fallback',
      }),
    );
    expect(second.plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-missing-token',
      receipt: { outcome: 'rejected' },
    });
    await second.adapter.disconnect();
  });

  it('rolls back pending, recent, contextTokens, and cursor atomically when persist fails', async () => {
    const { adapter, plane, pollCursors, logs, setPollHandler } = setup();
    await adapter.connect();

    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-atomic-2',
      msgs: [
        makeUserMessage(301, {
          text: 'must not be lost',
          context_token: 'ctx-301',
        }),
      ],
    }));

    const saveSpy = vi
      .spyOn(ManagedWeixinStateStore.prototype, 'save')
      .mockImplementationOnce(() => {
        throw new Error('Managed Weixin state could not be saved', {
          cause: new Error('ENOSPC'),
        });
      });

    await adapter.tick();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(plane.admitted).toHaveLength(0);
    expect(logs.some((l) => l.includes('ENOSPC'))).toBe(true);
    const onDiskAfterFail = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(onDiskAfterFail.cursor).toBeUndefined();
    expect(onDiskAfterFail.pending).toEqual([]);
    expect(onDiskAfterFail.contextTokens).toEqual({});

    // Next tick re-polls with the rolled-back cursor ('') and admits the message.
    await adapter.tick();
    expect(pollCursors).toEqual(['', '']);
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'weixin:301',
    ]);
    const onDiskAfterRetry = JSON.parse(
      readFileSync(adapter.stateFile, 'utf8'),
    );
    expect(onDiskAfterRetry.cursor).toBe('buf-atomic-2');
    expect(onDiskAfterRetry.contextTokens['wx_alice@im.wechat']).toBe(
      'ctx-301',
    );
    await adapter.disconnect();
  });

  it('preserves cursor when pending reaches capacity mid-batch and drains the rest on later ticks without loss', async () => {
    const { adapter, plane, pollCursors, setPollHandler } = setup();
    await adapter.connect();

    // Hold submissions with transient 503 so pending accumulates up to capacity.
    plane.refuseSubmit = { status: 503 };
    const batch = Array.from(
      { length: MANAGED_WEIXIN_PENDING_LIMIT + 3 },
      (_, i) => makeUserMessage(400 + i, { text: `msg-${i}` }),
    );
    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-after-large-batch',
      msgs: batch,
    }));

    await adapter.tick();
    const afterFull = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterFull.pending).toHaveLength(MANAGED_WEIXIN_PENDING_LIMIT);
    // Cursor MUST NOT advance because 3 messages did not fit into pending.
    expect(afterFull.cursor).toBeUndefined();

    // While pending is still full, polling is paused.
    await adapter.tick();
    expect(pollCursors).toHaveLength(1);

    // Control plane recovers: tick drains the 32 pending claims, re-polls from
    // old cursor '', dedupes the first 32, stages & admits the remaining 3,
    // and only now advances cursor.
    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(pollCursors).toEqual(['', '']);
    expect(plane.admitted).toHaveLength(MANAGED_WEIXIN_PENDING_LIMIT + 3);
    const afterDrain = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterDrain.cursor).toBe('buf-after-large-batch');
    expect(afterDrain.pending).toEqual([]);
    await adapter.disconnect();
  });

  it('handles errcode -14 session expired with a latched diagnostic while preserving cursor', async () => {
    const { adapter, logs, pollCursors, setPollHandler } = setup();
    await adapter.connect();

    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-live',
      msgs: [],
    }));
    await adapter.tick();
    expect(JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor).toBe(
      'buf-live',
    );

    // Return errcode -14 twice in response body, then throw WeixinApiError(-14):
    // cursor must stay intact and log must latch to a single diagnostic line.
    setPollHandler(async () => ({
      ret: 0,
      errcode: -14,
      errmsg: 'session expired',
    }));
    await adapter.tick();
    await adapter.tick();
    setPollHandler(async () => {
      throw new WeixinApiError('expired', 200, 0, -14);
    });
    await adapter.tick();

    expect(
      logs.filter((l) => l.includes('session expired (errcode -14)')),
    ).toHaveLength(1);
    expect(pollCursors.slice(1)).toEqual(['buf-live', 'buf-live', 'buf-live']);
    expect(JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor).toBe(
      'buf-live',
    );
    await adapter.disconnect();
  });

  it('stalls on repeated instance-scoped refusals, pauses polling, probes held claim, and resets on fresh admission', async () => {
    const { adapter, plane, pollCursors, setPollHandler } = setup();
    await adapter.connect();

    setPollHandler(async () => ({
      ret: 0,
      get_updates_buf: 'buf-stall',
      msgs: [makeUserMessage(501), makeUserMessage(502)],
    }));
    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    await adapter.tick();

    const afterStall = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('weixin:502');
    expect(afterStall.pending[0].held).toBe(true);

    // While stalled, tick probes held claim without polling new updates.
    await adapter.tick();
    expect(pollCursors).toHaveLength(1);

    plane.refuseSubmit = undefined;
    setPollHandler(async (cursor) => ({
      ret: 0,
      get_updates_buf: cursor,
      msgs: [],
    }));
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual([
      'weixin:502',
    ]);
    const afterRecover = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterRecover.pending).toEqual([]);
    expect(afterRecover.instanceRefusals).toBe(0);
    await adapter.disconnect();
  });

  it('classifies definitive vs unknown send failures, contains transient orphan refusals, and stops writing on lock compromise', async () => {
    const { adapter, plane, sent, setSendFail, compromise } = setup();
    await adapter.connect();

    const defErr: WeixinSendFailure = Object.assign(new Error('400'), {
      definitive: true,
    });
    setSendFail(defErr);
    plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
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
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'y' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-unk',
      receipt: { outcome: 'unknown' },
    });

    // Transient orphan refusal must not starve subsequent deliveries.
    setSendFail(undefined);
    let refuseId = 'd-stuck';
    const origReceipt = plane.receipt.bind(plane);
    plane.receipt = async (id, r) => {
      if (id === refuseId) {
        throw Object.assign(new Error('HTTP 503'), { status: 503 });
      }
      return origReceipt(id, r);
    };
    plane.outbox.push({
      deliveryId: 'd-stuck',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'stuck' }],
    });
    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['stuck']);

    plane.outbox.push({
      deliveryId: 'd-next',
      replyContext: {
        toUserId: 'wx_alice@im.wechat',
        contextToken: 'ctx-1',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'next' }],
    });
    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['stuck', 'next']);
    expect(plane.receipts.at(-1)?.deliveryId).toBe('d-next');

    // Once fault clears, orphan settles without re-sending.
    refuseId = '';
    await adapter.tick();
    expect(sent.map((s) => s.text)).toEqual(['stuck', 'next']);
    expect(plane.receipts.at(-1)?.deliveryId).toBe('d-stuck');

    // Lock compromise stops writes and skips controlPlane.disconnect().
    const beforeCompromise = readFileSync(adapter.stateFile, 'utf8');
    compromise();
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(beforeCompromise);
  });

  it('aborts an in-flight getUpdates poll immediately on disconnect', async () => {
    let sawAbort = false;
    const { adapter, setPollHandler } = setup();
    await adapter.connect();

    setPollHandler(
      async (_cursor, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            sawAbort = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const tickPromise = adapter.tick();
    await new Promise((r) => setImmediate(r));
    await adapter.disconnect();
    await tickPromise;
    expect(sawAbort).toBe(true);
  });
});
