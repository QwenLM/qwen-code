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
  MANAGED_FEISHU_PENDING_LIMIT,
  ManagedFeishuStateStore,
  RECENT_LIMIT,
  validManagedFeishuState,
  type ManagedFeishuState,
} from './managed-state.js';

function makeEvent(id: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: 'oc_chat1',
      threadId: 'oc_chat1',
    },
    senderId: 'ou_alice',
    chatId: 'oc_chat1',
    threadId: 'oc_chat1',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: { chatId: 'oc_chat1', senderId: 'ou_alice', appId: 'cli_1' },
  };
}

describe('ManagedFeishuStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'feishu-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'feishu-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory across destinations while isolating ledgers by registration identity', () => {
    const a = new ManagedFeishuStateStore('lark', cwd, 'cli_1', 'dest-a');
    const b = new ManagedFeishuStateStore('lark', cwd, 'cli_1', 'dest-b');
    const otherApp = new ManagedFeishuStateStore(
      'lark',
      cwd,
      'cli_2',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherApp.directory).not.toBe(a.directory);
  });

  it('round-trips valid state and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedFeishuStateStore('lark', cwd, 'cli_1', 'dest-a');
    expect(store.load()).toBeUndefined();
    const state: ManagedFeishuState = {
      version: 1,
      generation: 1,
      pending: [{ eventId: 'feishu:m1', event: makeEvent('feishu:m1') }],
      outbound: [{ deliveryId: 'd1', ordinal: 0, messageId: 'mid-1' }],
      recent: ['feishu:m0'],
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

  it('rejects over-cap pending/recent arrays and missing nested carriers', () => {
    const valid: ManagedFeishuState = {
      version: 1,
      generation: 1,
      pending: [{ eventId: 'feishu:m1', event: makeEvent('feishu:m1') }],
      outbound: [],
      recent: [],
    };
    expect(validManagedFeishuState(valid)).toBe(true);
    expect(
      validManagedFeishuState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_FEISHU_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `feishu:m${i}`,
            event: makeEvent(`feishu:m${i}`),
          }),
        ),
      }),
    ).toBe(false);
    expect(
      validManagedFeishuState({
        ...valid,
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `m${i}`),
      }),
    ).toBe(false);
    expect(
      validManagedFeishuState({
        ...valid,
        pending: [
          {
            eventId: 'feishu:m1',
            event: {
              ...makeEvent('feishu:m1'),
              replyContext: { chatId: '', senderId: 'ou_alice' },
            },
          },
        ],
      }),
    ).toBe(false);
  });
});
