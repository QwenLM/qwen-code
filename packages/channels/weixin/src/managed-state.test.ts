/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONTEXT_TOKEN_LIMIT,
  MANAGED_WEIXIN_PENDING_LIMIT,
  ManagedWeixinStateStore,
  RECENT_LIMIT,
  validManagedWeixinState,
  type ManagedWeixinState,
} from './managed-state.js';

function makeEvent(id: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: 'wx_alice@im.wechat',
      threadId: 'wx_alice@im.wechat',
    },
    senderId: 'wx_alice@im.wechat',
    chatId: 'wx_alice@im.wechat',
    threadId: 'wx_alice@im.wechat',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: {
      toUserId: 'wx_alice@im.wechat',
      contextToken: 'ctx-tok-1',
    },
  };
}

describe('ManagedWeixinStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'weixin-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'weixin-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory across destinations while isolating ledgers by registration identity', () => {
    const a = new ManagedWeixinStateStore('wx', cwd, 'bot@im.bot', 'dest-a');
    const b = new ManagedWeixinStateStore('wx', cwd, 'bot@im.bot', 'dest-b');
    const otherBot = new ManagedWeixinStateStore(
      'wx',
      cwd,
      'bot2@im.bot',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherBot.directory).not.toBe(a.directory);
  });

  it('round-trips valid state and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedWeixinStateStore(
      'wx',
      cwd,
      'bot@im.bot',
      'dest-a',
    );
    expect(store.load()).toBeUndefined();
    const state: ManagedWeixinState = {
      version: 1,
      generation: 1,
      cursor: 'buf-1',
      contextTokens: { 'wx_alice@im.wechat': 'ctx-tok-1' },
      pending: [{ eventId: 'weixin:101', event: makeEvent('weixin:101') }],
      outbound: [
        {
          deliveryId: 'd1',
          ordinal: 0,
          messageId: 'mid-1',
          receipt: {
            outcome: 'accepted',
            ordinal: 0,
            providerMessageId: 'mid-1',
            acceptedAt: 1700000000000,
          },
        },
      ],
      recent: ['weixin:100'],
    };
    store.save(state);
    expect(store.load()).toEqual(state);

    writeFileSync(store.file, '{bad');
    expect(() => store.load()).toThrow(/is not valid JSON/);

    writeFileSync(
      store.file,
      JSON.stringify({
        ...state,
        pending: [{ ...state.pending[0], held: 'false' }],
      }),
    );
    expect(() => store.load()).toThrow(/is invalid/);

    rmSync(store.file);
    mkdirSync(store.file);
    expect(() => store.load()).toThrow(/could not be read/);
  });

  it('fails closed on invalid cursor, contextTokens bounds/entries, replyContext, and array caps', () => {
    const valid: ManagedWeixinState = {
      version: 1,
      generation: 1,
      cursor: 'buf-1',
      contextTokens: { 'wx_alice@im.wechat': 'ctx-tok-1' },
      pending: [{ eventId: 'weixin:1', event: makeEvent('weixin:1') }],
      outbound: [],
      recent: [],
    };
    expect(validManagedWeixinState(valid)).toBe(true);
    expect(validManagedWeixinState({ ...valid, cursor: undefined })).toBe(true);
    expect(validManagedWeixinState({ ...valid, cursor: 42 })).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        batchProgress: {
          cursor: 'buf-1',
          offset: 32,
          anchorIndex: 31,
          anchorEventId: 'weixin:32',
        },
      }),
    ).toBe(true);
    expect(
      validManagedWeixinState({
        ...valid,
        batchProgress: {
          cursor: 'buf-1',
          offset: 0,
          anchorIndex: 0,
          anchorEventId: 'weixin:1',
        },
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        batchProgress: {
          cursor: 'buf-1',
          offset: 32,
          anchorIndex: 32,
          anchorEventId: 'weixin:32',
        },
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        batchProgress: {
          cursor: 'buf-1',
          offset: 32,
          anchorIndex: 31,
          anchorEventId: '',
        },
      }),
    ).toBe(false);
    expect(validManagedWeixinState({ ...valid, batchProgress: [] })).toBe(
      false,
    );
    expect(validManagedWeixinState({ ...valid, contextTokens: null })).toBe(
      false,
    );
    expect(validManagedWeixinState({ ...valid, contextTokens: [] })).toBe(
      false,
    );
    expect(
      validManagedWeixinState({
        ...valid,
        contextTokens: { '': 'ctx-1' },
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        contextTokens: { 'wx_alice@im.wechat': '' },
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        contextTokens: Object.fromEntries(
          Array.from({ length: CONTEXT_TOKEN_LIMIT + 1 }, (_, i) => [
            `u-${i}`,
            `tok-${i}`,
          ]),
        ),
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_WEIXIN_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `weixin:${i + 1}`,
            event: makeEvent(`weixin:${i + 1}`),
          }),
        ),
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `m${i}`),
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        pending: [
          {
            eventId: 'weixin:1',
            event: {
              ...makeEvent('weixin:1'),
              replyContext: {
                toUserId: 'wx_alice@im.wechat',
                contextToken: '',
              },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedWeixinState({
        ...valid,
        pending: [
          {
            eventId: 'weixin:1',
            event: {
              ...makeEvent('weixin:1'),
              replyContext: { toUserId: '', contextToken: 'ctx-1' },
            },
          },
        ],
      }),
    ).toBe(false);
    // Reject sparse arrays in pending.
    const sparsePending = new Array(1) as ManagedWeixinState['pending'];
    expect(validManagedWeixinState({ ...valid, pending: sparsePending })).toBe(
      false,
    );
  });
});
