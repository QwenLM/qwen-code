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
  MANAGED_DWS_PENDING_LIMIT,
  ManagedDwsStateStore,
  RECENT_LIMIT,
  validManagedDwsState,
  type ManagedDwsState,
} from './managed-state.js';
import { DWS_MAX_SELF_SENDER_IDS } from './dws-protocol.js';

function makeEvent(id: string, replyMessageId?: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: 'cid-1',
      threadId: 'cid-1',
    },
    senderId: 'ding-alice',
    chatId: 'cid-1',
    threadId: 'cid-1',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: {
      conversationId: 'cid-1',
      senderId: 'ding-alice',
      accountId: 'corp-a',
      ...(replyMessageId !== undefined ? { replyMessageId } : {}),
    },
  };
}

describe('ManagedDwsStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'dws-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'dws-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory across destinations while isolating ledgers by registration identity and profileScope', () => {
    const a = new ManagedDwsStateStore('work', cwd, 'corp-a', 'dest-a');
    const b = new ManagedDwsStateStore('work', cwd, 'corp-a', 'dest-b');
    const otherProfile = new ManagedDwsStateStore(
      'work',
      cwd,
      'corp-b',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherProfile.directory).not.toBe(a.directory);
  });

  it('round-trips valid state and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedDwsStateStore('work', cwd, 'corp-a', 'dest-a');
    expect(store.load()).toBeUndefined();
    const state: ManagedDwsState = {
      version: 1,
      generation: 1,
      selfSenderIds: ['ding-self-1'],
      pending: [
        { eventId: 'dws:e1', event: makeEvent('dws:e1', 'msg-1'), held: true },
        { eventId: 'dws:e2', event: makeEvent('dws:e2') },
      ],
      outbound: [{ deliveryId: 'd1', ordinal: 0, messageId: 'mid-1' }],
      recent: ['dws:e0'],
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

  it('rejects over-cap arrays, non-boolean held, and invalid nested replyContext', () => {
    const valid: ManagedDwsState = {
      version: 1,
      generation: 1,
      pending: [{ eventId: 'dws:e1', event: makeEvent('dws:e1', 'm1') }],
      outbound: [],
      recent: [],
    };
    expect(validManagedDwsState(valid)).toBe(true);

    expect(
      validManagedDwsState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_DWS_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `dws:e${i}`,
            event: makeEvent(`dws:e${i}`),
          }),
        ),
      }),
    ).toBe(false);

    expect(
      validManagedDwsState({
        ...valid,
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `dws:r${i}`),
      }),
    ).toBe(false);

    // Missing accountId in replyContext
    expect(
      validManagedDwsState({
        ...valid,
        pending: [
          {
            eventId: 'dws:e1',
            event: {
              ...makeEvent('dws:e1'),
              replyContext: {
                conversationId: 'cid-1',
                senderId: 'ding-alice',
              },
            },
          },
        ],
      }),
    ).toBe(false);

    // Empty conversationId in replyContext
    expect(
      validManagedDwsState({
        ...valid,
        pending: [
          {
            eventId: 'dws:e1',
            event: {
              ...makeEvent('dws:e1'),
              replyContext: {
                conversationId: '',
                senderId: 'ding-alice',
                accountId: 'corp-a',
              },
            },
          },
        ],
      }),
    ).toBe(false);

    // Empty replyMessageId string when present
    expect(
      validManagedDwsState({
        ...valid,
        pending: [
          {
            eventId: 'dws:e1',
            event: makeEvent('dws:e1', ''),
          },
        ],
      }),
    ).toBe(false);

    // Invalid selfSenderIds (empty, control char, or over-cap)
    expect(validManagedDwsState({ ...valid, selfSenderIds: [''] })).toBe(false);
    expect(validManagedDwsState({ ...valid, selfSenderIds: ['bad\nid'] })).toBe(
      false,
    );
    expect(
      validManagedDwsState({
        ...valid,
        selfSenderIds: Array.from(
          { length: DWS_MAX_SELF_SENDER_IDS + 1 },
          (_, i) => `self-${i}`,
        ),
      }),
    ).toBe(false);
  });
});
