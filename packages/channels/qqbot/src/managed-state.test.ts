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
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MANAGED_QQ_PENDING_LIMIT,
  MANAGED_QQ_REPLY_SEQ_LIMIT,
  ManagedQqStateStore,
  RECENT_LIMIT,
  validManagedQqState,
  type ManagedQqState,
} from './managed-state.js';
import {
  QQ_INVALID_TOKEN_CODES,
  QQ_RATE_LIMIT_CODES,
  QQ_TRANSIENT_ERROR_CODES,
  extractQQPrivateTextEvent,
  isDefinitiveQQHttpFailure,
  redactQQSecret,
  splitQQText,
} from './qq-protocol.js';

const ALICE_OPENID = '0123456789ABCDEF0123456789ABCDEF';
const MALLORY_OPENID = 'FEDCBA9876543210FEDCBA9876543210';

function makeEvent(id: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: ALICE_OPENID,
      threadId: ALICE_OPENID,
    },
    senderId: ALICE_OPENID,
    chatId: ALICE_OPENID,
    threadId: ALICE_OPENID,
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: {
      openId: ALICE_OPENID,
      senderId: ALICE_OPENID,
      appId: '102000001',
      replyMsgId: 'raw-m1',
    },
  };
}

describe('qq-protocol pure helpers', () => {
  it('splits text without breaking UTF-16 surrogate pairs and rejects blank text', () => {
    expect(splitQQText('')).toEqual([]);
    expect(splitQQText('   \n\t  ')).toEqual([]);
    expect(splitQQText('hello', 10)).toEqual(['hello']);

    // Surrogate pair '😀' spans UTF-16 indices [3, 4]; limit=4 must back off to 3.
    const emojiChunks = splitQQText('abc😀def', 4);
    expect(emojiChunks).toEqual(['abc', '😀de', 'f']);
    for (const chunk of emojiChunks) {
      expect(chunk).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(chunk).not.toMatch(/^[\uDC00-\uDFFF]/);
    }

    // Even limit=1 with a leading surrogate pair or paragraph break makes clean progress.
    expect(splitQQText('😀a', 1)).toEqual(['😀', 'a']);
    expect(splitQQText('\n\na\n\nb', 1)).toEqual(['a', 'b']);

    // Prefers paragraph breaks when available in the upper half of the chunk window.
    expect(splitQQText('first para\n\nsecond para', 15)).toEqual([
      'first para\n\n',
      'second para',
    ]);
  });

  it('extracts valid C2C private text events and rejects bot, missing id, bad openid, or blank text', () => {
    expect(
      extractQQPrivateTextEvent({
        id: ' msg-1 ',
        author: { user_openid: ` ${ALICE_OPENID} ` },
        content: '  hi there  ',
      }),
    ).toEqual({
      messageId: 'msg-1',
      senderId: ALICE_OPENID,
      text: 'hi there',
    });

    expect(
      extractQQPrivateTextEvent({
        id: 'msg-bot',
        author: { user_openid: ALICE_OPENID, bot: true },
        content: 'hi',
      }),
    ).toBeUndefined();

    expect(
      extractQQPrivateTextEvent({
        id: '',
        author: { user_openid: ALICE_OPENID },
        content: 'hi',
      }),
    ).toBeUndefined();

    expect(
      extractQQPrivateTextEvent({
        id: 'msg-bad-id',
        author: { user_openid: 'not-a-32-hex-openid' },
        content: 'hi',
      }),
    ).toBeUndefined();

    expect(
      extractQQPrivateTextEvent({
        id: 'msg-empty',
        author: { user_openid: ALICE_OPENID },
        content: '   ',
      }),
    ).toBeUndefined();
  });

  it('conservatively classifies QQ HTTP failures and redacts secrets', () => {
    // Only 4xx outside 401/407/408/429 with a non-transient parsed numeric code is definitive.
    expect(isDefinitiveQQHttpFailure(400, 40054001)).toBe(true);
    expect(isDefinitiveQQHttpFailure(403, 11200)).toBe(true);
    expect(isDefinitiveQQHttpFailure(404, 11201)).toBe(true);

    // Code-less 4xx, code 0, 401/407/408/429, 5xx, token/rate-limit/transient codes stay non-definitive.
    expect(isDefinitiveQQHttpFailure(400, undefined)).toBe(false);
    expect(isDefinitiveQQHttpFailure(400, 0)).toBe(false);
    expect(isDefinitiveQQHttpFailure(401, 11200)).toBe(false);
    expect(isDefinitiveQQHttpFailure(407, 11200)).toBe(false);
    expect(isDefinitiveQQHttpFailure(408, 11200)).toBe(false);
    expect(isDefinitiveQQHttpFailure(429, 11200)).toBe(false);
    expect(isDefinitiveQQHttpFailure(500, 40054001)).toBe(false);
    for (const code of [
      ...QQ_INVALID_TOKEN_CODES,
      ...QQ_RATE_LIMIT_CODES,
      ...QQ_TRANSIENT_ERROR_CODES,
    ]) {
      expect(isDefinitiveQQHttpFailure(400, code)).toBe(false);
    }

    expect(
      redactQQSecret('err secret-val and tok-val', ['secret-val', 'tok-val']),
    ).toBe('err [REDACTED] and [REDACTED]');
  });
});

describe('ManagedQqStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'qq-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'qq-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory across destinations, separates sandbox vs prod, and never writes appSecret', () => {
    const prodA = new ManagedQqStateStore(
      'qq',
      cwd,
      '102000001',
      false,
      'dest-a',
    );
    const prodB = new ManagedQqStateStore(
      'qq',
      cwd,
      '102000001',
      false,
      'dest-b',
    );
    const sandbox = new ManagedQqStateStore(
      'qq',
      cwd,
      '102000001',
      true,
      'dest-a',
    );
    const otherApp = new ManagedQqStateStore(
      'qq',
      cwd,
      '102000002',
      false,
      'dest-a',
    );

    expect(prodA.directory).toBe(prodB.directory);
    expect(prodA.file).not.toBe(prodB.file);
    expect(sandbox.directory).not.toBe(prodA.directory);
    expect(otherApp.directory).not.toBe(prodA.directory);
  });

  it('round-trips valid state including replySeq and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedQqStateStore(
      'qq',
      cwd,
      '102000001',
      false,
      'dest-a',
    );
    expect(store.load()).toBeUndefined();
    const state: ManagedQqState = {
      version: 1,
      generation: 1,
      pending: [{ eventId: 'qq:m1', event: makeEvent('qq:m1') }],
      outbound: [{ deliveryId: 'd1', ordinal: 0, messageId: 'mid-1' }],
      recent: ['qq:m0'],
      replySeq: { 'raw-m1': 2 },
    };
    store.save(state);
    expect(store.load()).toEqual(state);
    expect(readFileSync(store.file, 'utf8')).not.toContain('secret');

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

  it('rejects over-cap pending/recent/replySeq, invalid openId, and malformed replySeq entries', () => {
    const valid: ManagedQqState = {
      version: 1,
      generation: 1,
      pending: [{ eventId: 'qq:m1', event: makeEvent('qq:m1') }],
      outbound: [],
      recent: [],
      replySeq: { 'raw-m1': 1 },
    };
    expect(validManagedQqState(valid)).toBe(true);

    expect(
      validManagedQqState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_QQ_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `qq:m${i}`,
            event: makeEvent(`qq:m${i}`),
          }),
        ),
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `m${i}`),
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        replySeq: Object.fromEntries(
          Array.from({ length: MANAGED_QQ_REPLY_SEQ_LIMIT + 1 }, (_, i) => [
            `msg-${i}`,
            1,
          ]),
        ),
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        replySeq: { 'raw-m1': 0 },
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        pending: [
          {
            eventId: 'qq:m1',
            event: {
              ...makeEvent('qq:m1'),
              replyContext: {
                openId: 'invalid-openid',
                senderId: ALICE_OPENID,
                appId: '102000001',
              },
            },
          },
        ],
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        pending: [
          {
            eventId: 'qq:m1',
            event: {
              ...makeEvent('qq:m1'),
              replyContext: {
                openId: ALICE_OPENID,
                senderId: ALICE_OPENID,
                appId: '',
              },
            },
          },
        ],
      }),
    ).toBe(false);

    // replyContext.senderId must equal replyContext.openId and event.senderId.
    expect(
      validManagedQqState({
        ...valid,
        pending: [
          {
            eventId: 'qq:m1',
            event: {
              ...makeEvent('qq:m1'),
              replyContext: {
                ...makeEvent('qq:m1').replyContext,
                senderId: MALLORY_OPENID,
              },
            },
          },
        ],
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        pending: [
          {
            eventId: 'qq:m1',
            event: {
              ...makeEvent('qq:m1'),
              replyContext: {
                ...makeEvent('qq:m1').replyContext,
                openId: MALLORY_OPENID,
              },
            },
          },
        ],
      }),
    ).toBe(false);

    expect(
      validManagedQqState({
        ...valid,
        pending: [
          {
            eventId: 'qq:m1',
            event: {
              ...makeEvent('qq:m1'),
              senderId: MALLORY_OPENID,
            },
          },
        ],
      }),
    ).toBe(false);
  });
});
