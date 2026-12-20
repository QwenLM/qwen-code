/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import { getCredsFilePath, saveCredentials } from './accounts.js';
import {
  ManagedQqAdapter,
  qqSettings,
  type ManagedQqAdapterDeps,
  type ManagedQqStreamEvent,
  type QqSendFailure,
} from './managed-qq-adapter.js';
import { createManagedQqDeps } from './managed-qq-deps.js';
import {
  MANAGED_QQ_PENDING_LIMIT,
  MANAGED_QQ_REPLY_SEQ_LIMIT,
} from './managed-state.js';

const ALICE_OPENID = '0123456789ABCDEF0123456789ABCDEF';
const MALLORY_OPENID = 'FEDCBA9876543210FEDCBA9876543210';
const SECRET_VALUE = 'super-secret-qq-credential-never-log';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeC2CEvent(
  id: string,
  overrides: {
    openId?: string;
    content?: string;
    bot?: boolean;
  } = {},
): ManagedQqStreamEvent {
  return {
    eventType: 'C2C_MESSAGE_CREATE',
    payload: {
      id,
      author: {
        user_openid:
          overrides.openId !== undefined ? overrides.openId : ALICE_OPENID,
        ...(overrides.bot !== undefined ? { bot: overrides.bot } : {}),
      },
      content: overrides.content ?? `hello ${id}`,
    },
  };
}

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|qq|a1|w1|.';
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

describe('ManagedQqAdapter', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'qq-adapter-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'qq-adapter-ws-'));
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
    const sent: Array<{
      openId: string;
      text: string;
      messageId: string;
      replyMsgId?: string;
      msgSeq?: number;
    }> = [];
    const logs: string[] = [];
    let push: ((event: ManagedQqStreamEvent) => void) | undefined;
    let triggerCompromise: (() => void) | undefined;
    let sendFail: QqSendFailure | undefined;
    let nextProviderId: string | undefined;

    const deps: ManagedQqAdapterDeps = {
      createStreamClient: (_settings, onEvent) => {
        push = onEvent;
        return {
          connect: vi.fn(async () => undefined),
          disconnect: vi.fn(),
        };
      },
      sendMessage: async (openId, text, messageId, replyMsgId, msgSeq) => {
        if (sendFail) throw sendFail;
        sent.push({ openId, text, messageId, replyMsgId, msgSeq });
        return {
          providerMessageId: nextProviderId ?? `qq-prov-${sent.length}`,
        };
      },
      lock: async (_dir, onCompromised) => {
        triggerCompromise = onCompromised;
        return async () => {};
      },
      now: () => 1700000000000,
      log: (line) => logs.push(line),
    };

    const adapter = new ManagedQqAdapter({
      name: 'qq-main',
      cwd,
      config: {
        type: 'qq',
        appID: '102000001',
        appSecret: SECRET_VALUE,
        allowedUsers: [ALICE_OPENID],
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
      push: (e: ManagedQqStreamEvent) => push!(e),
      compromise: () => triggerCompromise!(),
      setSendFail: (err?: QqSendFailure) => {
        sendFail = err;
      },
      setProviderId: (id?: string) => {
        nextProviderId = id;
      },
    };
  }

  it('validates qqSettings including partial config refusal, credential fallback, sandbox flag, and pairing refusal', () => {
    expect(() => qqSettings({})).toThrow(/appID/);
    expect(() => qqSettings({ appID: '102000001' })).toThrow(/appSecret/);
    expect(() => qqSettings({ appSecret: 'sec' })).toThrow(/appID/);
    expect(() =>
      qqSettings({ appID: '102000001\n', appSecret: 'sec' }),
    ).toThrow(/appID/);
    expect(() =>
      qqSettings({ appID: '102000001', appSecret: 'sec', sandbox: 'yes' }),
    ).toThrow(/sandbox must be a boolean/);

    // Partial config never falls back to stored credentials.
    const loader = vi.fn(() => ({
      appId: 'stored-id',
      appSecret: 'stored-sec',
    }));
    expect(() => qqSettings({ appID: '102000001' }, loader)).toThrow(
      /appSecret/,
    );
    expect(loader).not.toHaveBeenCalled();

    // Missing both falls back to explicit loader or persisted credentials file.
    expect(qqSettings({}, loader)).toMatchObject({
      appId: 'stored-id',
      appSecret: 'stored-sec',
      sandbox: false,
    });
    expect(loader).toHaveBeenCalledTimes(1);

    saveCredentials(getCredsFilePath('qq_saved'), 'file-app', 'file-sec');
    expect(qqSettings({ sandbox: true }, 'qq saved')).toMatchObject({
      appId: 'file-app',
      appSecret: 'file-sec',
      sandbox: true,
    });

    expect(() => setup({ privatePolicy: 'pairing' })).toThrow(
      /does not support privatePolicy "pairing"/,
    );
  });

  it('registers qq without leaking appSecret, admits private C2C text once, and skips group/bot/invalid/disallowed', async () => {
    const { adapter, plane, logs, push } = setup();
    await adapter.connect();
    expect(plane.registrations).toEqual([
      { platform: 'qq', accountId: '102000001', gen: 1 },
    ]);
    expect(JSON.stringify(plane.registrations)).not.toContain(SECRET_VALUE);

    push(makeC2CEvent('m1'));
    push(makeC2CEvent('m1')); // dedupe while pending
    push({
      eventType: 'GROUP_AT_MESSAGE_CREATE',
      payload: { id: 'grp-1', group_openid: ALICE_OPENID, content: 'hi' },
    });
    push(makeC2CEvent('m-bot', { bot: true }));
    push(makeC2CEvent('')); // missing id
    push(makeC2CEvent('m-bad-openid', { openId: 'not-hex' }));
    push(makeC2CEvent('m-blank', { content: '   ' }));
    push(makeC2CEvent('m-mallory', { openId: MALLORY_OPENID }));

    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    expect(plane.admitted[0]).toMatchObject({
      platformEventId: 'qq:m1',
      senderId: ALICE_OPENID,
      chatId: ALICE_OPENID,
      threadId: ALICE_OPENID,
      text: 'hello m1',
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: ALICE_OPENID,
        threadId: ALICE_OPENID,
      },
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
        replyMsgId: 'm1',
      },
    });
    expect(logs.some((l) => l.includes('group message grp-1'))).toBe(true);
    expect(logs.some((l) => l.includes('bot message m-bot'))).toBe(true);
    expect(logs.some((l) => l.includes('without an id'))).toBe(true);
    expect(logs.some((l) => l.includes('m-bad-openid'))).toBe(true);
    expect(logs.some((l) => l.includes('m-blank'))).toBe(true);
    expect(
      logs.some((l) => l.includes(`sender ${MALLORY_OPENID} is not allowed`)),
    ).toBe(true);

    // State file and logs must never contain appSecret.
    expect(readFileSync(adapter.stateFile, 'utf8')).not.toContain(SECRET_VALUE);
    expect(logs.join('\n')).not.toContain(SECRET_VALUE);

    // Redelivery after settle is deduped via recent window.
    push(makeC2CEvent('m1'));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);

    await adapter.disconnect();
    expect(plane.disconnected).toBe(1);
  });

  it('prefixes sandbox accountId distinctly without leaking appSecret', async () => {
    const { adapter, plane } = setup({ sandbox: true });
    await adapter.connect();
    expect(plane.registrations).toEqual([
      { platform: 'qq', accountId: 'sandbox:102000001', gen: 1 },
    ]);
    await adapter.disconnect();
  });

  it('stalls on repeated instance-scoped refusals, probes held claim, and resets on fresh admission', async () => {
    const { adapter, plane, push } = setup();
    await adapter.connect();
    push(makeC2CEvent('m1'));
    push(makeC2CEvent('m2'));
    plane.refuseSubmit = { status: 404, code: 'workspace_not_found' };
    await adapter.tick();
    const afterStall = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterStall.pending).toHaveLength(1);
    expect(afterStall.pending[0].eventId).toBe('qq:m2');
    expect(afterStall.pending[0].held).toBe(true);

    plane.refuseSubmit = undefined;
    await adapter.tick();
    expect(plane.admitted.map((e) => e.platformEventId)).toEqual(['qq:m2']);
    const afterRecover = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterRecover.pending).toEqual([]);
    expect(afterRecover.instanceRefusals).toBe(0);
    await adapter.disconnect();
  });

  it('sends claimed segments with monotonic replySeq, rejects cross-app/invalid targets, classifies failures, and replays orphans', async () => {
    const { adapter, plane, sent, setSendFail, setProviderId } = setup();
    await adapter.connect();

    setProviderId('qq-provider-msg-1');
    plane.outbox.push({
      deliveryId: 'd-ok',
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
        replyMsgId: 'inbound-1',
      },
      segments: [
        { ordinal: 0, segmentId: 's0', text: 'first' },
        { ordinal: 1, segmentId: 's1', text: 'second' },
      ],
    });
    // Cross-account target (appId mismatch) must be rejected without sending.
    plane.outbox.push({
      deliveryId: 'd-wrong-app',
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: 'other-app',
        replyMsgId: 'inbound-2',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    // Invalid openId must be rejected without sending.
    plane.outbox.push({
      deliveryId: 'd-bad-openid',
      replyContext: {
        openId: '../evil',
        senderId: ALICE_OPENID,
        appId: '102000001',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });
    // Allowed senderId with a different openId must also be rejected without sending.
    plane.outbox.push({
      deliveryId: 'd-sender-mismatch',
      replyContext: {
        openId: MALLORY_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
        replyMsgId: 'inbound-3',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'nope' }],
    });

    await adapter.tick();
    expect(sent.map((s) => ({ text: s.text, msgSeq: s.msgSeq }))).toEqual([
      { text: 'first', msgSeq: 1 },
      { text: 'second', msgSeq: 2 },
    ]);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: 'qq-provider-msg-1',
        }),
      },
      {
        deliveryId: 'd-ok',
        receipt: expect.objectContaining({
          outcome: 'accepted',
          ordinal: 1,
          providerMessageId: 'qq-provider-msg-1',
        }),
      },
      { deliveryId: 'd-wrong-app', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-bad-openid', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-sender-mismatch', receipt: { outcome: 'rejected' } },
    ]);

    // Persisted replySeq tracks the monotonic counter across deliveries.
    const savedAfterOk = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(savedAfterOk.replySeq).toEqual({ 'inbound-1': 2 });

    // Definitive failure -> rejected; ambiguous failure -> unknown.
    setProviderId(undefined);
    setSendFail(Object.assign(new Error('400'), { definitive: true }));
    plane.outbox.push({
      deliveryId: 'd-def',
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
        replyMsgId: 'inbound-1',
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
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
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
    // Accepted requires the provider message id; a blank id stays unknown.
    setProviderId('');
    plane.outbox.push({
      deliveryId: 'd-no-provider-id',
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'w' }],
    });
    await adapter.tick();
    expect(plane.receipts.at(-1)).toEqual({
      deliveryId: 'd-no-provider-id',
      receipt: { outcome: 'unknown' },
    });
    setProviderId(undefined);
    const sendsBefore = sent.length;
    plane.refuseReceipt = { status: 503 };
    plane.outbox.push({
      deliveryId: 'd-orphan',
      replyContext: {
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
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

  it('bounds replySeq map to MANAGED_QQ_REPLY_SEQ_LIMIT entries', async () => {
    const { adapter, plane } = setup();
    mkdirSync(dirname(adapter.stateFile), { recursive: true });
    const seedSeq = Object.fromEntries(
      Array.from({ length: MANAGED_QQ_REPLY_SEQ_LIMIT - 1 }, (_, i) => [
        `m-${i}`,
        1,
      ]),
    );
    writeFileSync(
      adapter.stateFile,
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        replySeq: seedSeq,
      }),
    );

    await adapter.connect();
    for (
      let i = MANAGED_QQ_REPLY_SEQ_LIMIT - 1;
      i < MANAGED_QQ_REPLY_SEQ_LIMIT + 3;
      i++
    ) {
      plane.outbox.push({
        deliveryId: `d-${i}`,
        replyContext: {
          openId: ALICE_OPENID,
          senderId: ALICE_OPENID,
          appId: '102000001',
          replyMsgId: `m-${i}`,
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: 'ok' }],
      });
    }
    await adapter.tick();
    const saved = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(Object.keys(saved.replySeq)).toHaveLength(
      MANAGED_QQ_REPLY_SEQ_LIMIT,
    );
    expect(saved.replySeq['m-0']).toBeUndefined();
    expect(saved.replySeq['m-2']).toBeUndefined();
    expect(saved.replySeq['m-3']).toBe(1);
    expect(saved.replySeq[`m-${MANAGED_QQ_REPLY_SEQ_LIMIT + 2}`]).toBe(1);
    await adapter.disconnect();
  });

  it('drops with latched diagnostic when pending is full and stops writing on lock compromise', async () => {
    const { adapter, plane, logs, push, compromise } = setup();
    await adapter.connect();
    for (let i = 0; i < MANAGED_QQ_PENDING_LIMIT + 3; i++) {
      push(makeC2CEvent(`cap-${i}`));
    }
    expect(
      logs.filter((l) => l.includes('no durable claim slot')),
    ).toHaveLength(1);

    const beforeCompromise = readFileSync(adapter.stateFile, 'utf8');
    compromise();
    push(makeC2CEvent('after-compromise'));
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
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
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
        openId: ALICE_OPENID,
        senderId: ALICE_OPENID,
        appId: '102000001',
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

  it('stops sending when lock ownership is lost while fetching the access token', async () => {
    const result = await runLockLossScenario('token');
    expect(result.sendBodies).toHaveLength(0);
    expect(result.receipts).toEqual([
      { deliveryId: 'd-lock-token', receipt: { outcome: 'unknown' } },
    ]);
    expect(result.state.outbound).toHaveLength(1);
    expect(result.state.outbound[0].receipt).toBeUndefined();
  });

  it('stops remaining chunks when lock ownership is lost during the first chunk send', async () => {
    const result = await runLockLossScenario('chunk');
    expect(result.sendBodies).toHaveLength(1);
    expect(result.sendBodies[0]).toMatchObject({
      content: '1234567890',
      msg_id: 'reply-chunk',
      msg_seq: 1,
    });
    expect(result.receipts).toEqual([
      { deliveryId: 'd-lock-chunk', receipt: { outcome: 'unknown' } },
    ]);
    expect(result.state.outbound).toHaveLength(1);
    expect(result.state.outbound[0].receipt).toBeUndefined();
  });

  async function runLockLossScenario(scenario: 'token' | 'chunk'): Promise<{
    sendBodies: Array<Record<string, unknown>>;
    receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }>;
    state: {
      outbound: Array<{ deliveryId: string; receipt?: ManagedReceipt }>;
    };
  }> {
    const sendBodies: Array<Record<string, unknown>> = [];
    const tokenStarted = deferred();
    const tokenRelease = deferred();
    const chunkStarted = deferred();
    const chunkRelease = deferred();
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const url = req.url ?? '';
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const respond = (status: number, value: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(value));
          } catch {
            // The aborted client closed its socket.
          }
        };
        if (url.includes('/getAppAccessToken')) {
          tokenStarted.resolve();
          void (
            scenario === 'token' ? tokenRelease.promise : Promise.resolve()
          ).then(() =>
            respond(200, { access_token: 'tok-abort', expires_in: 7200 }),
          );
          return;
        }
        if (url.includes('/v2/users/')) {
          sendBodies.push(body);
          chunkStarted.resolve();
          void chunkRelease.promise.then(() =>
            respond(200, { id: `qq-chunk-${sendBodies.length}` }),
          );
          return;
        }
        respond(404, {});
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const plane = new FakeControlPlane();
      const settings = {
        appId: '102000001',
        appSecret: SECRET_VALUE,
        sandbox: false,
      };
      const realDeps = createManagedQqDeps({
        settings,
        apiBaseUrl: base,
        tokenUrl: `${base}/app/getAppAccessToken`,
        chunkLimit: 10,
        log: () => {},
      });
      let compromise!: () => void;
      const deps: ManagedQqAdapterDeps = {
        ...realDeps,
        createStreamClient: () => ({
          connect: vi.fn(async () => undefined),
          disconnect: vi.fn(),
        }),
        lock: async (_dir, onCompromised) => {
          compromise = onCompromised;
          return async () => {};
        },
      };
      const adapter = new ManagedQqAdapter({
        name: 'qq-main',
        cwd,
        config: {
          type: 'qq',
          appID: '102000001',
          appSecret: SECRET_VALUE,
          allowedUsers: [ALICE_OPENID],
        },
        controlPlane: plane,
        deps,
        pollLoop: false,
      });
      await adapter.connect();
      plane.outbox.push({
        deliveryId: `d-lock-${scenario}`,
        replyContext: {
          openId: ALICE_OPENID,
          senderId: ALICE_OPENID,
          appId: '102000001',
          replyMsgId: `reply-${scenario}`,
        },
        segments: [{ ordinal: 0, segmentId: 's0', text: '1234567890abcdefgh' }],
      });
      const tickPromise = adapter.tick();
      if (scenario === 'token') {
        await tokenStarted.promise;
        compromise();
        tokenRelease.resolve();
      } else {
        await chunkStarted.promise;
        compromise();
        chunkRelease.resolve();
      }
      await tickPromise;
      await adapter.disconnect();
      const state = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
      return { sendBodies, receipts: plane.receipts, state };
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
