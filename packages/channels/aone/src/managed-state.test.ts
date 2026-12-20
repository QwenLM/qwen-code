/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MANAGED_OUTBOUND_LIMIT } from '@qwen-code/channel-base';
import type { ManagedInboundEvent } from '@qwen-code/channel-base';
import {
  MANAGED_AONE_PENDING_LIMIT,
  ManagedAoneStateStore,
  RECENT_LIMIT,
  validManagedAoneState,
  type ManagedAoneState,
} from './managed-state.js';

function makeEvent(
  eventId: string,
  repo = 'test/repo',
  mrId = 30825167,
): ManagedInboundEvent {
  return {
    accountGeneration: 1,
    platformEventId: eventId,
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: repo,
      threadId: `mr:${mrId}`,
    },
    senderId: 'alice',
    chatId: repo,
    threadId: `mr:${mrId}`,
    subject: null,
    text: 'Aone CR metadata\n\nqwen: do something',
    attachments: [],
    replyContext: {
      repo,
      mrId,
      senderId: 'alice',
      commentId: '5000',
    },
  };
}

function freshState(): ManagedAoneState {
  return {
    version: 1,
    generation: 1,
    cursor: { baselineAt: '2026-12-20T02:00:00.000Z', repos: {} },
    pending: [],
    outbound: [],
    recent: [],
  };
}

function pendingEntry(eventId = 'aone:1000', repo = 'test/repo') {
  return {
    eventId,
    event: makeEvent(eventId, repo),
    repo,
  };
}

describe('ManagedAoneStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'aone-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'aone-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory across destinations while isolating ledgers by registration identity and account', () => {
    const a = new ManagedAoneStateStore('aone-1', cwd, 'stub-bot', 'dest-a');
    const b = new ManagedAoneStateStore('aone-1', cwd, 'stub-bot', 'dest-b');
    const otherAccount = new ManagedAoneStateStore(
      'aone-1',
      cwd,
      'other-bot',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherAccount.directory).not.toBe(a.directory);
    expect(a.directory).toContain('/channels/');
    expect(a.directory).toMatch(/aone-[0-9a-f]{16}$/);
  });

  it('round-trips valid state and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedAoneStateStore(
      'aone-1',
      cwd,
      'stub-bot',
      'dest-a',
    );
    expect(store.load()).toBeUndefined();
    const state: ManagedAoneState = {
      version: 1,
      generation: 2,
      instanceRefusals: 1,
      cursor: {
        baselineAt: '2026-12-20T02:00:00.000Z',
        repos: { 'test/repo': 1000 },
        lastPoll: { 'test/repo': '2026-12-20T03:00:00.000Z' },
      },
      pending: [{ ...pendingEntry(), held: true }],
      outbound: [
        {
          deliveryId: 'd1',
          ordinal: 0,
          messageId: 'mid-1',
          receipt: {
            outcome: 'accepted',
            ordinal: 0,
            providerMessageId: '999',
            acceptedAt: 1_700_000_000_000,
          },
        },
      ],
      recent: ['aone:999'],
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
});

function stateWith(patch: Record<string, unknown>) {
  return { ...freshState(), ...patch };
}

describe('validManagedAoneState', () => {
  it('accepts a fresh state and a fully populated one', () => {
    expect(validManagedAoneState(freshState())).toBe(true);
    const state = freshState();
    state.cursor.repos['test/repo'] = 42;
    state.cursor.lastPoll = { 'test/repo': '2026-12-20T03:00:00.000Z' };
    state.pending = [{ ...pendingEntry(), held: false }];
    state.outbound = [
      {
        deliveryId: 'd1',
        ordinal: 1,
        messageId: 'mid-1',
        receipt: { outcome: 'unknown' },
      },
    ];
    state.recent = ['aone:41'];
    expect(validManagedAoneState(state)).toBe(true);
  });

  it('rejects malformed top-level fields and caps', () => {
    expect(validManagedAoneState(null)).toBe(false);
    expect(validManagedAoneState([])).toBe(false);
    for (const patch of [
      { version: 2 },
      { generation: 0 },
      { generation: 1.5 },
      { instanceRefusals: -1 },
      { instanceRefusals: '1' },
      {
        pending: Array.from(
          { length: MANAGED_AONE_PENDING_LIMIT + 1 },
          (_, index) => pendingEntry(`aone:${index + 1}`),
        ),
      },
      { recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `e${i}`) },
      { recent: [''] },
      { recent: [7] },
    ]) {
      expect(validManagedAoneState(stateWith(patch))).toBe(false);
    }
  });

  it('rejects malformed cursors including non-ISO baseline/lastPoll and empty repository keys', () => {
    const iso = '2026-12-20T02:00:00.000Z';
    for (const cursor of [
      { baselineAt: 'not-a-date', repos: {} },
      { baselineAt: 123, repos: {} },
      { baselineAt: iso, repos: [] },
      { baselineAt: iso, repos: { '': 1 } },
      { baselineAt: iso, repos: { 'test/repo': -1 } },
      { baselineAt: iso, repos: { 'test/repo': 1.5 } },
      { baselineAt: iso, repos: {}, lastPoll: { 'test/repo': 'nope' } },
      { baselineAt: iso, repos: {}, lastPoll: { '': iso } },
      { baselineAt: iso, repos: {}, lastPoll: [] },
    ]) {
      expect(validManagedAoneState(stateWith({ cursor }))).toBe(false);
    }
  });

  it('rejects pending entries without matching ids, strict held boolean, or complete nested carriers', () => {
    const base = pendingEntry();
    expect(validManagedAoneState(stateWith({ pending: [base] }))).toBe(true);
    for (const entry of [
      { ...base, held: 'false' },
      { ...base, held: 1 },
      { ...base, repo: '' },
      { ...base, event: makeEvent('aone:other') },
      { ...base, repo: 'other/repo' },
    ]) {
      expect(validManagedAoneState(stateWith({ pending: [entry] }))).toBe(
        false,
      );
    }

    const ctx = (event: ManagedInboundEvent) =>
      event.replyContext as Record<string, unknown>;
    const mutations: Array<(event: ManagedInboundEvent) => void> = [
      (e) => (e.semanticRevision = 2 as never),
      (e) => (e.accountGeneration = 0),
      (e) => (e.senderId = ''),
      (e) => (e.threadId = 'issue:1'),
      (e) => (e.subject = 1 as never),
      (e) => (e.text = 1 as never),
      (e) => (e.attachments = null as never),
      (e) => (e.scope.kind = 'user' as never),
      (e) => (e.scope.senderId = 'alice' as never),
      (e) => (e.scope.chatId = 'other/repo'),
      (e) => (e.scope.threadId = 'mr:1'),
      (e) => (e.replyContext = []),
      (e) => (ctx(e)['token'] = 'secret'),
      (e) => (ctx(e)['repo'] = 'other/repo'),
      (e) => (ctx(e)['mrId'] = 0),
      (e) => (ctx(e)['mrId'] = 1.5),
      (e) => (ctx(e)['senderId'] = ''),
      (e) => (ctx(e)['commentId'] = ''),
    ];
    for (const mutate of mutations) {
      const entry = pendingEntry();
      mutate(entry.event);
      expect(validManagedAoneState(stateWith({ pending: [entry] }))).toBe(
        false,
      );
    }
  });

  it('rejects malformed outbound ledgers and over-cap arrays', () => {
    for (const outbound of [
      [{ deliveryId: 'd1', ordinal: 0 }],
      [{ deliveryId: '', ordinal: 0, messageId: 'mid', receipt: undefined }],
      [{ deliveryId: 'd1', ordinal: -1, messageId: 'mid' }],
      [
        {
          deliveryId: 'd1',
          ordinal: 0,
          messageId: 'mid',
          receipt: { outcome: 'delivered' },
        },
      ],
      Array.from({ length: MANAGED_OUTBOUND_LIMIT + 1 }, (_, ordinal) => ({
        deliveryId: 'd1',
        ordinal,
        messageId: `mid-${ordinal}`,
      })),
    ]) {
      expect(validManagedAoneState(stateWith({ outbound }))).toBe(false);
    }
  });
});
