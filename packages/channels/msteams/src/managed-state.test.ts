/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Activity } from '@microsoft/agents-activity';
import { managedChannelEntryDir } from '@qwen-code/channel-base';
import { normalizeActivity } from './activity.js';
import {
  MANAGED_TEAMS_PENDING_LIMIT,
  ManagedTeamsStateStore,
  validManagedTeamsState,
  type ManagedTeamsState,
} from './managed-state.js';
import {
  isValidTeamsReplyContext,
  teamsInboundToManagedEvent,
  validateTeamsTargetSnapshot,
} from './msteams-protocol.js';
import type { TeamsInboundEvent } from './types.js';

const credentials = {
  appId: 'teams-bot',
  appPassword: 'super-secret-password',
  tenantId: 'Tenant-A',
};

function target(overrides: Record<string, unknown> = {}) {
  return {
    chatId: 'msteams:tenant-a:chat-1',
    reference: {
      channelId: 'msteams',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: 'chat-1' },
      agent: { id: '28:teams-bot' },
    },
    ...overrides,
  };
}

function replyContext(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt-1',
    senderId: 'msteams:tenant-a:user-a',
    isGroup: false,
    target: target(),
    ...overrides,
  };
}

function inboundEvent(overrides: Record<string, unknown> = {}) {
  const chatId = 'msteams:tenant-a:chat-1';
  return {
    accountGeneration: 1,
    platformEventId: 'msteams:evt-1',
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId,
      threadId: chatId,
    },
    senderId: 'msteams:tenant-a:user-a',
    chatId,
    threadId: chatId,
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: replyContext(),
    ...overrides,
  };
}

function validState(): ManagedTeamsState {
  return {
    version: 1,
    generation: 1,
    pending: [
      {
        eventId: 'msteams:evt-1',
        event: inboundEvent() as ManagedTeamsState['pending'][number]['event'],
      },
    ],
    outbound: [
      {
        deliveryId: 'delivery-1',
        ordinal: 0,
        messageId: 'message-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: 'provider-1',
          acceptedAt: 1700000000000,
        },
      },
    ],
    recent: ['msteams:old'],
  };
}

describe('validManagedTeamsState', () => {
  it('accepts a strict valid state and minimal outbound entries', () => {
    expect(validManagedTeamsState(validState())).toBe(true);
    const minimal = validState();
    minimal.outbound = [{ deliveryId: 'delivery-2', ordinal: 1 }];
    expect(validManagedTeamsState(minimal)).toBe(true);
  });

  it('rejects malformed top-level state shapes and bounds', () => {
    for (const value of [null, [], 'state', 42]) {
      expect(validManagedTeamsState(value)).toBe(false);
    }
    expect(validManagedTeamsState({ ...validState(), version: 2 })).toBe(false);
    expect(validManagedTeamsState({ ...validState(), generation: 0 })).toBe(
      false,
    );
    expect(validManagedTeamsState({ ...validState(), generation: 1.5 })).toBe(
      false,
    );
    expect(
      validManagedTeamsState({ ...validState(), instanceRefusals: -1 }),
    ).toBe(false);
    expect(
      validManagedTeamsState({ ...validState(), instanceRefusals: '1' }),
    ).toBe(false);
    expect(validManagedTeamsState({ ...validState(), extra: true })).toBe(
      false,
    );
    expect(
      validManagedTeamsState({ ...validState(), pending: {}, outbound: [] }),
    ).toBe(false);
    expect(
      validManagedTeamsState({ ...validState(), outbound: {}, pending: [] }),
    ).toBe(false);
    expect(validManagedTeamsState({ ...validState(), recent: 'nope' })).toBe(
      false,
    );
    expect(validManagedTeamsState({ ...validState(), recent: [1] })).toBe(
      false,
    );
  });

  it('caps pending, outbound and recent collections', () => {
    const state = validState();
    state.pending = [];
    for (let i = 0; i < MANAGED_TEAMS_PENDING_LIMIT; i += 1) {
      state.pending.push({
        eventId: `msteams:evt-${i}`,
        event: inboundEvent({
          platformEventId: `msteams:evt-${i}`,
          replyContext: replyContext({ eventId: `evt-${i}` }),
        }) as ManagedTeamsState['pending'][number]['event'],
      });
    }
    expect(validManagedTeamsState(state)).toBe(true);
    state.pending.push({
      eventId: 'msteams:overflow',
      event: inboundEvent({
        platformEventId: 'msteams:overflow',
        replyContext: replyContext({ eventId: 'overflow' }),
      }) as ManagedTeamsState['pending'][number]['event'],
    });
    expect(validManagedTeamsState(state)).toBe(false);

    const outbound = validState();
    outbound.outbound = Array.from({ length: 65 }, (_, i) => ({
      deliveryId: `d-${i}`,
      ordinal: 0,
    }));
    expect(validManagedTeamsState(outbound)).toBe(false);

    const recent = validState();
    recent.recent = Array.from({ length: 257 }, (_, i) => `r-${i}`);
    expect(validManagedTeamsState(recent)).toBe(false);
  });

  it('rejects malformed pending entries and events', () => {
    const p = (s: ManagedTeamsState) => s.pending[0]!;
    const e = (s: ManagedTeamsState) => p(s).event;
    const c = (s: ManagedTeamsState) =>
      e(s).replyContext as Record<string, unknown>;
    const t = (s: ManagedTeamsState) =>
      c(s)['target'] as Record<string, unknown>;
    const r = (s: ManagedTeamsState) =>
      t(s)['reference'] as Record<string, unknown>;
    const mutations: Array<(s: ManagedTeamsState) => void> = [
      (s) => (p(s).eventId = ''),
      (s) => (e(s).platformEventId = 'msteams:other'),
      (s) => (c(s)['senderId'] = 'msteams:tenant-a:other'),
      (s) => (e(s).chatId = 'msteams:tenant-a:other'),
      (s) => (e(s).threadId = 'msteams:tenant-a:other'),
      (s) => (e(s).scope.chatId = 'msteams:tenant-a:other'),
      (s) => (e(s).scope.threadId = 'msteams:tenant-a:other'),
      (s) => ((p(s) as unknown as Record<string, unknown>)['held'] = 'yes'),
      (s) => ((p(s) as unknown as Record<string, unknown>)['extra'] = true),
      (s) => ((e(s) as unknown as Record<string, unknown>)['extra'] = true),
      (s) => (e(s).accountGeneration = 0),
      (s) => (e(s).semanticRevision = 2 as 1),
      (s) => (e(s).scope.kind = 'other' as 'chat_thread'),
      (s) => ((e(s).scope as { senderId: unknown }).senderId = 'x'),
      (s) => (e(s).scope.chatId = ''),
      (s) => (e(s).scope.threadId = ''),
      (s) => (e(s).senderId = ''),
      (s) => (e(s).chatId = ''),
      (s) => (e(s).threadId = ''),
      (s) => ((e(s) as unknown as { subject: unknown }).subject = 7),
      (s) => ((e(s) as unknown as { text: unknown }).text = 7),
      (s) =>
        ((e(s) as unknown as { attachments: unknown }).attachments = 'none'),
      (s) =>
        (e(s).attachments = [
          {
            fileName: 'a',
            mimeType: 'b',
            bytesBase64: 'c',
            extra: true,
          } as never,
        ]),
      (s) => (e(s).attachments = [{ fileName: 'a', mimeType: 'b' } as never]),
      (s) => (c(s)['extra'] = true),
      (s) => (c(s)['eventId'] = ''),
      (s) => (c(s)['senderId'] = ''),
      (s) => (c(s)['isGroup'] = 'no'),
      (s) => (t(s)['extra'] = true),
      (s) => (t(s)['chatId'] = 'teams:tenant-a:chat-1'),
      (s) => (t(s)['threadId'] = ''),
      (s) => (r(s)['channelId'] = 'slack'),
      (s) => (r(s)['serviceUrl'] = ''),
      (s) => (r(s)['conversation'] = { id: '' }),
      (s) => (r(s)['agent'] = { name: 'no id' }),
      (s) => (r(s)['extra'] = true),
    ];
    for (const mutate of mutations) {
      const state = validState();
      mutate(state);
      expect(validManagedTeamsState(state)).toBe(false);
    }
  });

  it('rejects malformed outbound entries and receipts', () => {
    const o = (s: ManagedTeamsState) => s.outbound[0]!;
    const mutations: Array<(s: ManagedTeamsState) => void> = [
      (s) => ((o(s) as unknown as Record<string, unknown>)['extra'] = true),
      (s) => (o(s).deliveryId = ''),
      (s) => (o(s).ordinal = -1),
      (s) => (o(s).ordinal = 1.5),
      (s) => (o(s).messageId = ''),
      (s) =>
        (o(s).receipt = {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '',
          acceptedAt: 1,
        }),
      (s) => (o(s).receipt = { outcome: 'unknown', extra: true } as never),
    ];
    for (const mutate of mutations) {
      const state = validState();
      mutate(state);
      expect(validManagedTeamsState(state)).toBe(false);
    }
  });
});

describe('Microsoft Teams managed protocol helpers', () => {
  function normalizedEvent(id = 'message-1'): TeamsInboundEvent {
    const event = normalizeActivity(
      'teams',
      { appId: credentials.appId, tenantId: credentials.tenantId },
      Activity.fromObject({
        type: 'message',
        id,
        channelId: 'msteams',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user', aadObjectId: 'user-a' },
        recipient: { id: '28:teams-bot' },
        conversation: {
          id: 'chat-1',
          conversationType: 'personal',
          tenantId: 'tenant-a',
        },
        channelData: { tenant: { id: 'tenant-a' } },
        text: 'hello',
      }),
    );
    if (!event) throw new Error('expected normalized Teams event');
    return event;
  }

  it('maps an inbound event to the managed event contract', () => {
    const event = normalizedEvent();
    const managed = teamsInboundToManagedEvent('teams', event, 3);
    expect(managed).toMatchObject({
      accountGeneration: 3,
      platformEventId: `msteams:${event.eventId}`,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'msteams:tenant-a:chat-1',
        threadId: 'msteams:tenant-a:chat-1',
      },
      senderId: 'msteams:tenant-a:user-a',
      chatId: 'msteams:tenant-a:chat-1',
      threadId: 'msteams:tenant-a:chat-1',
      subject: null,
      text: 'hello',
      attachments: [],
    });
    expect(managed.replyContext).toEqual({
      eventId: event.eventId,
      senderId: 'msteams:tenant-a:user-a',
      isGroup: false,
      target: event.target,
    });
    expect(managed.replyContext).not.toBe(event.target);
    expect(() => teamsInboundToManagedEvent('other', event)).toThrow(
      /does not belong/,
    );
  });

  it('validates structured and configured reply target snapshots', () => {
    const event = normalizedEvent();
    const context = teamsInboundToManagedEvent('teams', event).replyContext;
    expect(isValidTeamsReplyContext(context)).toBe(true);
    expect(
      validateTeamsTargetSnapshot(
        { appId: credentials.appId, tenantId: credentials.tenantId },
        context,
      ),
    ).toBe(true);
    expect(
      validateTeamsTargetSnapshot(
        { appId: 'other-bot', tenantId: credentials.tenantId },
        context,
      ),
    ).toBe(false);
    expect(
      validateTeamsTargetSnapshot(
        { appId: credentials.appId, tenantId: 'other-tenant' },
        context,
      ),
    ).toBe(false);
    expect(
      isValidTeamsReplyContext({
        ...(context as Record<string, unknown>),
        extra: true,
      }),
    ).toBe(false);
  });
});

describe('ManagedTeamsStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'msteams-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'msteams-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('keys its directory by name, appId and lowercased tenant without the secret', () => {
    const store = new ManagedTeamsStateStore(
      'teams',
      cwd,
      credentials.appId,
      credentials.tenantId,
    );
    expect(store.directory).toBe(
      managedChannelEntryDir(cwd, 'msteams', [
        'teams',
        credentials.appId,
        'tenant-a',
      ]),
    );
    expect(store.directory).not.toContain(credentials.appPassword);
    expect(store.file).not.toContain(credentials.appPassword);
  });
});
