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
  deriveTelegramBotIdentityKey,
  extractTelegramBotIdFromToken,
} from './telegram-protocol.js';
import {
  MANAGED_TELEGRAM_PENDING_LIMIT,
  ManagedTelegramStateStore,
  RECENT_LIMIT,
  validManagedTelegramState,
  type ManagedTelegramState,
} from './managed-state.js';

function makeEvent(id: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: '1001',
      threadId: '1001',
    },
    senderId: '2002',
    chatId: '1001',
    threadId: '1001',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: { chatId: '1001', senderId: '2002', botId: '987654' },
  };
}

describe('ManagedTelegramStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'telegram-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'telegram-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('derives non-secret bot identity keys without leaking the token', () => {
    expect(extractTelegramBotIdFromToken('123456:AAHsecretValue')).toBe(
      '123456',
    );
    expect(extractTelegramBotIdFromToken('not-a-bot-token')).toBeUndefined();
    expect(extractTelegramBotIdFromToken('123456:')).toBeUndefined();

    const numericKey = deriveTelegramBotIdentityKey('123456:AAHsecretValue');
    expect(numericKey).toBe('123456');
    expect(numericKey).not.toContain('AAHsecretValue');

    const fallbackKey = deriveTelegramBotIdentityKey('opaque-secret-token');
    expect(fallbackKey).toMatch(/^[0-9a-f]{16}$/);
    expect(fallbackKey).not.toContain('opaque-secret-token');
  });

  it('shares one lock directory across destinations while isolating ledgers by registration identity', () => {
    const a = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-a');
    const b = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-b');
    const otherBot = new ManagedTelegramStateStore(
      'tg',
      cwd,
      '111222',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherBot.directory).not.toBe(a.directory);
  });

  it('round-trips valid state including lastUpdateId 0 and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-a');
    expect(store.load()).toBeUndefined();
    const state: ManagedTelegramState = {
      version: 1,
      generation: 1,
      lastUpdateId: 0,
      lastUpdateExpiresAt: 1700604800000,
      pending: [{ eventId: 'telegram:10', event: makeEvent('telegram:10') }],
      outbound: [{ deliveryId: 'd1', ordinal: 0, messageId: 'mid-1' }],
      recent: ['telegram:9'],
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

  it('rejects invalid lastUpdateId/expiry coupling, over-cap arrays, and missing nested replyContext fields', () => {
    const valid: ManagedTelegramState = {
      version: 1,
      generation: 1,
      lastUpdateId: 42,
      lastUpdateExpiresAt: 1700604800000,
      pending: [{ eventId: 'telegram:42', event: makeEvent('telegram:42') }],
      outbound: [],
      recent: [],
    };
    expect(validManagedTelegramState(valid)).toBe(true);
    expect(
      validManagedTelegramState({ ...valid, lastUpdateExpiresAt: undefined }),
    ).toBe(false);
    expect(
      validManagedTelegramState({ ...valid, lastUpdateId: undefined }),
    ).toBe(false);
    expect(
      validManagedTelegramState({ ...valid, lastUpdateExpiresAt: -1 }),
    ).toBe(false);
    expect(validManagedTelegramState({ ...valid, lastUpdateId: -1 })).toBe(
      false,
    );
    expect(validManagedTelegramState({ ...valid, lastUpdateId: 1.5 })).toBe(
      false,
    );
    expect(
      validManagedTelegramState({
        ...valid,
        lastUpdateId: '42' as unknown as number,
      }),
    ).toBe(false);
    expect(
      validManagedTelegramState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_TELEGRAM_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `telegram:${i}`,
            event: makeEvent(`telegram:${i}`),
          }),
        ),
      }),
    ).toBe(false);
    expect(
      validManagedTelegramState({
        ...valid,
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `u${i}`),
      }),
    ).toBe(false);
    expect(
      validManagedTelegramState({
        ...valid,
        pending: [
          {
            eventId: 'telegram:42',
            event: {
              ...makeEvent('telegram:42'),
              replyContext: { chatId: '1001', senderId: '2002', botId: '' },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedTelegramState({
        ...valid,
        pending: [
          {
            eventId: 'telegram:42',
            event: makeEvent('telegram:999'),
          },
        ],
      }),
    ).toBe(false);
  });

  it('scans sibling ledgers for the freshest unexpired entry cursor, skipping corrupt and schema-invalid files', () => {
    const a = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-a');
    const b = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-b');
    const c = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-c');
    const d = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-d');
    const e = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-e');
    const s = new ManagedTelegramStateStore('tg', cwd, '987654', 'dest-s');

    a.save({
      version: 1,
      generation: 1,
      lastUpdateId: 900,
      lastUpdateExpiresAt: 1000,
      pending: [],
      outbound: [],
      recent: [],
    });
    b.save({
      version: 1,
      generation: 1,
      lastUpdateId: 77,
      lastUpdateExpiresAt: 5000,
      pending: [],
      outbound: [],
      recent: [],
    });
    writeFileSync(c.file, '{corrupt');
    // D parses as JSON but fails full-state schema validation: untrusted cursor.
    writeFileSync(
      d.file,
      JSON.stringify({ lastUpdateId: 80, lastUpdateExpiresAt: 9000 }),
    );
    // E is valid and unexpired with the same expiry as B but a smaller id.
    e.save({
      version: 1,
      generation: 1,
      lastUpdateId: 50,
      lastUpdateExpiresAt: 5000,
      pending: [],
      outbound: [],
      recent: [],
    });
    // S is valid and unexpired with a larger id than B but an earlier expiry.
    s.save({
      version: 1,
      generation: 1,
      lastUpdateId: 900,
      lastUpdateExpiresAt: 3000,
      pending: [],
      outbound: [],
      recent: [],
    });

    // At now=2000, A (expires 1000) is expired and ignored; B (expires 5000) wins
    // over S (larger id 900 but expires 3000 — later expiry is the primary key)
    // and over E (same expiry 5000, smaller id — tie-break favors the larger id);
    // C is reported skipped (unreadable) and D is reported invalid (bad schema),
    // so D's larger 80 never becomes a cursor source.
    const scan = b.entryUpdateCursor(2000);
    expect(scan.cursor).toEqual({
      lastUpdateId: 77,
      lastUpdateExpiresAt: 5000,
    });
    expect(scan.skipped).toEqual([c.file]);
    expect(scan.invalid).toEqual([d.file]);

    // At now=5000, all remaining cursors are expired.
    expect(b.entryUpdateCursor(5000).cursor).toBeUndefined();
  });
});
