/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  createServer as createNetServer,
  connect as netConnect,
} from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Activity } from '@microsoft/agents-activity';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeActivity } from './activity.js';
import {
  ManagedTeamsAdapter,
  msteamsSettings,
  type ManagedTeamsAdapterDeps,
} from './managed-msteams-adapter.js';
import { createManagedTeamsIngress } from './managed-msteams-deps.js';
import {
  MANAGED_TEAMS_PENDING_LIMIT,
  type ManagedTeamsState,
} from './managed-state.js';
import { teamsInboundToManagedEvent } from './msteams-protocol.js';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsTarget,
  TeamsWebhookResponse,
} from './types.js';

const credentials: TeamsCredentials = {
  appId: 'teams-bot',
  appPassword: 'synthetic-teams-secret',
  tenantId: 'Tenant-A',
};
const ALLOWED_SENDER = 'msteams:tenant-a:user-a';

class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|msteams|teams|w1|.';
  registrations: Array<{
    platform: string;
    accountId: string;
    generation: number;
  }> = [];
  admitted: ManagedInboundEvent[] = [];
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  disconnected = 0;
  registerError?: Error;
  receiptFailures = 0;
  private claimCount = 0;

  async register(request: {
    platform: string;
    accountId: string;
    accountGeneration: number;
  }): Promise<void> {
    if (this.registerError) throw this.registerError;
    this.registrations.push({
      platform: request.platform,
      accountId: request.accountId,
      generation: request.accountGeneration,
    });
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    this.admitted.push(event);
    return {
      inputId: `in-${event.platformEventId}`,
      sessionId: 'session-1',
      replayed: false,
    };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    this.claimCount += 1;
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    if (this.receiptFailures > 0) {
      this.receiptFailures -= 1;
      throw Object.assign(new Error('transient receipt failure'), {
        status: 503,
      });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: 'delivered' };
  }

  pushDelivery(
    replyContext: unknown,
    segments: Array<{ ordinal: number; text: string }>,
    deliveryId = `delivery-${this.receipts.length + 1}`,
  ): ManagedClaimedDelivery {
    const delivery = {
      deliveryId,
      replyContext,
      segments: segments.map((segment) => ({
        ...segment,
        segmentId: `${deliveryId}-s-${segment.ordinal}`,
      })),
    };
    this.outbox.push(delivery);
    return delivery;
  }
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

let previousHome: string | undefined;
let qwenHome: string;
let cwd: string;
let opened: ManagedTeamsAdapter[] = [];

beforeEach(() => {
  previousHome = process.env['QWEN_HOME'];
  qwenHome = mkdtempSync(join(tmpdir(), 'msteams-adapter-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'msteams-adapter-ws-'));
  process.env['QWEN_HOME'] = qwenHome;
  opened = [];
});

afterEach(async () => {
  for (const adapter of opened) {
    await adapter.disconnect().catch(() => undefined);
  }
  if (previousHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousHome;
  rmSync(qwenHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  vi.useRealTimers();
});

function makeEvent(
  options: {
    id?: string;
    text?: string;
    conversationType?: string;
    conversationId?: string;
    aadObjectId?: string;
    name?: string;
  } = {},
): TeamsInboundEvent {
  const conversationType = options.conversationType ?? 'personal';
  const id = options.id ?? 'message-1';
  let text = options.text ?? 'hello';
  const entities =
    conversationType === 'personal'
      ? undefined
      : [
          {
            type: 'mention',
            text: '<at>Bot</at>',
            mentioned: { id: '28:teams-bot' },
          },
        ];
  if (conversationType !== 'personal' && !text.includes('<at>Bot</at>')) {
    text = `<at>Bot</at> ${text}`;
  }
  const event = normalizeActivity(
    options.name ?? 'teams',
    { appId: credentials.appId, tenantId: credentials.tenantId },
    Activity.fromObject({
      type: 'message',
      id,
      channelId: 'msteams',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user', aadObjectId: options.aadObjectId ?? 'user-a' },
      recipient: { id: '28:teams-bot' },
      conversation: {
        id: options.conversationId ?? 'chat-1',
        conversationType,
        tenantId: 'tenant-a',
      },
      channelData: { tenant: { id: 'tenant-a' } },
      text,
      ...(entities ? { entities } : {}),
    }),
  );
  if (!event) throw new Error('expected normalized Teams event');
  return event;
}

function makeGroupEvent(id: string) {
  return makeEvent({ id, conversationType: 'groupChat', conversationId: id });
}

function createHarness(
  options: {
    plane?: FakeControlPlane;
    config?: Record<string, unknown>;
    rawConfig?: Record<string, unknown>;
    events?: TeamsInboundEvent[];
    port?: number;
  } = {},
) {
  const plane = options.plane ?? new FakeControlPlane();
  const events = new Map<string, TeamsInboundEvent>();
  for (const event of options.events ?? []) {
    events.set(event.activityId, event);
  }
  const sent: Array<{ target: TeamsTarget; text: string }> = [];
  const logs: string[] = [];
  let acceptInbound: ((event: TeamsInboundEvent) => Promise<void>) | undefined;
  let triggerCompromise: (() => void) | undefined;
  let releaseCalls = 0;
  let sendImpl: (
    target: TeamsTarget,
    text: string,
    callIndex: number,
  ) => Promise<string> = async (_target, _text, callIndex) =>
    `receipt-${callIndex}`;
  const state = {
    port: options.port ?? 0,
    ingressResponse: undefined as TeamsWebhookResponse | undefined,
    ingressName: undefined as string | undefined,
    ingressCredentials: undefined as TeamsCredentials | undefined,
  };
  const deps: ManagedTeamsAdapterDeps = {
    createIngress: (name, passedCredentials, acceptInboundCallback) => {
      state.ingressName = name;
      state.ingressCredentials = passedCredentials;
      acceptInbound = acceptInboundCallback;
      const ingress: TeamsIngress = {
        handleWebhook: async (input) => {
          if (state.ingressResponse) return state.ingressResponse;
          const event = events.get(String(input.body['id'] ?? ''));
          if (!event) return { status: 400, headers: {} };
          try {
            await acceptInboundCallback(event);
            return { status: 200, headers: {} };
          } catch {
            return { status: 503, headers: {} };
          }
        },
      };
      return ingress;
    },
    createMessenger: () => ({
      sendMessage: async (target, text) => {
        sent.push({ target, text });
        return sendImpl(target, text, sent.length);
      },
    }),
    lock: async (_directory, onCompromised) => {
      triggerCompromise = onCompromised;
      return async () => {
        releaseCalls += 1;
      };
    },
    now: () => 1700000000000,
    log: (line) => logs.push(line),
  };
  const config: Record<string, unknown> = {
    type: 'msteams',
    appId: credentials.appId,
    appPassword: credentials.appPassword,
    tenantId: credentials.tenantId,
    allowedUsers: [ALLOWED_SENDER],
    privatePolicy: 'allowlist',
    groupPolicy: 'disabled',
    groups: {},
    cwd,
    ...options.config,
  };
  const port = state.port;
  const adapter = new ManagedTeamsAdapter({
    name: 'teams',
    cwd,
    config: { ...config, webhookPort: port },
    rawConfig: options.rawConfig,
    controlPlane: plane,
    deps,
    pollLoop: false,
  });
  opened.push(adapter);
  return {
    adapter,
    plane,
    deps,
    events,
    state,
    sent,
    logs,
    get acceptInbound() {
      return acceptInbound;
    },
    get compromise() {
      return triggerCompromise;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    setSendImpl(
      impl: (
        target: TeamsTarget,
        text: string,
        callIndex: number,
      ) => Promise<string>,
    ) {
      sendImpl = impl;
    },
  };
}

async function startHarness(options: Parameters<typeof createHarness>[0] = {}) {
  const port = await freePort();
  const harness = createHarness({ ...options, port });
  await harness.adapter.connect();
  return { ...harness, port };
}

async function post(
  port: number,
  body: unknown,
  path = '/api/messages',
): Promise<{ status: number; headers: Headers; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function readState(adapter: ManagedTeamsAdapter): ManagedTeamsState {
  return JSON.parse(
    readFileSync(adapter.stateFile, 'utf8'),
  ) as ManagedTeamsState;
}

describe('msteamsSettings', () => {
  const base = {
    appId: 'app-1',
    appPassword: 'secret-1',
    tenantId: 'Tenant-A',
  };

  it('applies defaults and normalizes the tenant casing', () => {
    const settings = msteamsSettings(base);
    expect(settings).toMatchObject({
      appId: 'app-1',
      appPassword: 'secret-1',
      tenantId: 'Tenant-A',
      webhookPort: 3978,
      webhookPath: '/api/messages',
      groupPolicy: 'disabled',
      pollInterval: 2000,
    });
  });

  it('rejects missing, blank, and control-character credentials', () => {
    for (const field of ['appId', 'appPassword', 'tenantId']) {
      for (const value of [undefined, '   ', 'bad\nvalue', 'bad\0value']) {
        expect(() => msteamsSettings({ ...base, [field]: value })).toThrow();
      }
    }
  });

  it('validates webhookPort as an integer in 1..65535', () => {
    expect(msteamsSettings({ ...base, webhookPort: 1 }).webhookPort).toBe(1);
    expect(msteamsSettings({ ...base, webhookPort: 65535 }).webhookPort).toBe(
      65535,
    );
    for (const port of [0, -1, 65536, 1.5, '3978', Number.NaN]) {
      expect(() => msteamsSettings({ ...base, webhookPort: port })).toThrow(
        /webhookPort/,
      );
    }
  });

  it('validates webhookPath', () => {
    expect(
      msteamsSettings({ ...base, webhookPath: '/hooks/teams' }).webhookPath,
    ).toBe('/hooks/teams');
    for (const path of [
      '',
      'api/messages',
      '/api/messages?x=1',
      '/api messages',
      '/api/messages\n',
      '/api/\u0000',
      123,
    ]) {
      expect(() => msteamsSettings({ ...base, webhookPath: path })).toThrow(
        /webhookPath/,
      );
    }
  });

  it('clamps pollInterval and reports the rewrite', () => {
    expect(msteamsSettings({ ...base, pollInterval: 500 })).toMatchObject({
      pollInterval: 500,
      pollIntervalRewritten: false,
    });
    expect(msteamsSettings({ ...base, pollInterval: 1 })).toMatchObject({
      pollInterval: 2000,
      pollIntervalRewritten: true,
    });
  });

  it('rejects explicit pairing policies for private and group access', () => {
    expect(() =>
      msteamsSettings({ ...base, privatePolicy: 'pairing' }),
    ).not.toThrow();
    const deps: ManagedTeamsAdapterDeps = {
      createIngress: () => ({
        handleWebhook: async () => ({ status: 200, headers: {} }),
      }),
      createMessenger: () => ({ sendMessage: async () => 'receipt-1' }),
      lock: async () => async () => undefined,
    };
    const build = (
      config: Record<string, unknown>,
      rawConfig?: Record<string, unknown>,
    ) =>
      new ManagedTeamsAdapter({
        name: 'teams',
        cwd,
        config: { ...base, webhookPort: 3978, ...config },
        rawConfig,
        controlPlane: new FakeControlPlane(),
        deps,
      });
    expect(() => build({ privatePolicy: 'pairing' })).toThrow(
      /privatePolicy "pairing"/,
    );
    expect(() => build({}, { privatePolicy: 'pairing' })).toThrow(
      /privatePolicy "pairing"/,
    );
    expect(() => msteamsSettings(base, { groupPolicy: 'pairing' })).toThrow(
      /groupPolicy "pairing"/,
    );
    expect(() => msteamsSettings({ ...base, groupPolicy: 'pairing' })).toThrow(
      /groupPolicy "pairing"/,
    );
  });

  it('treats an unconfigured raw groupPolicy as disabled despite injected defaults', () => {
    expect(msteamsSettings({ ...base, groupPolicy: 'open' }, {})).toMatchObject(
      { groupPolicy: 'disabled' },
    );
    expect(
      msteamsSettings(
        { ...base, groupPolicy: 'open' },
        { groupPolicy: 'open' },
      ),
    ).toMatchObject({ groupPolicy: 'open' });
    expect(
      msteamsSettings(
        { ...base, groupPolicy: 'allowlist' },
        { groupPolicy: 'allowlist' },
      ),
    ).toMatchObject({ groupPolicy: 'allowlist' });
  });
});

describe('ManagedTeamsAdapter connect and ingress', () => {
  it('registers the fixed secret-free accountId and loads the expected credentials', async () => {
    const { adapter, plane, state } = await startHarness();
    expect(plane.registrations).toEqual([
      {
        platform: 'msteams',
        accountId: 'tenant-a:teams-bot',
        generation: 1,
      },
    ]);
    expect(adapter.accountId).toBe('tenant-a:teams-bot');
    expect(adapter.accountId).not.toContain(credentials.appPassword);
    expect(adapter.stateFile).not.toContain(credentials.appPassword);
    expect(state.ingressName).toBe('teams');
    expect(state.ingressCredentials).toEqual({
      appId: credentials.appId,
      appPassword: credentials.appPassword,
      tenantId: credentials.tenantId,
    });
    expect(adapter.generation).toBe(1);
  });

  it('does not listen when registration fails', async () => {
    const port = await freePort();
    const plane = new FakeControlPlane();
    plane.registerError = new Error('registration refused');
    const harness = createHarness({ plane, port });
    await expect(harness.adapter.connect()).rejects.toThrow(
      'registration refused',
    );
    await expect(
      fetch(`http://127.0.0.1:${port}/api/messages`),
    ).rejects.toThrow();
    expect(harness.releaseCalls).toBe(1);
  });

  it('deregisters the channel when the listener fails to bind', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (blocker.address() as AddressInfo).port;
    const plane = new FakeControlPlane();
    const harness = createHarness({ plane, port });
    try {
      await expect(harness.adapter.connect()).rejects.toThrow();
      expect(plane.registrations).toHaveLength(1);
      expect(plane.disconnected).toBe(1);
      expect(harness.releaseCalls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('routes only POST webhookPath and enforces body parsing limits', async () => {
    const event = makeEvent({ id: 'route-1' });
    const { adapter, port, state } = await startHarness({
      events: [event],
    });
    const wrongPath = await fetch(`http://127.0.0.1:${port}/wrong`, {
      method: 'POST',
      body: JSON.stringify({ id: 'route-1' }),
    });
    expect(wrongPath.status).toBe(404);
    await wrongPath.text();
    const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/messages`);
    expect(wrongMethod.status).toBe(404);
    await wrongMethod.text();
    expect((await post(port, '{not json')).status).toBe(400);
    expect((await post(port, [1, 2, 3])).status).toBe(400);
    expect((await post(port, 'hello')).status).toBe(400);
    expect(
      (await post(port, { id: 'route-1', body: 'x'.repeat(1024 * 1024) }))
        .status,
    ).toBe(413);
    expect(readState(adapter).pending).toEqual([]);
    expect(state.ingressResponse).toBeUndefined();
  });

  it('writes the ingress status, headers and body back unchanged', async () => {
    const { port, state, adapter } = await startHarness();
    state.ingressResponse = {
      status: 202,
      headers: { 'x-teams-test': 'ok' },
      body: { accepted: true },
    };
    const response = await post(port, { id: 'whatever' });
    expect(response.status).toBe(202);
    expect(response.headers.get('x-teams-test')).toBe('ok');
    expect(JSON.parse(response.text)).toEqual({ accepted: true });
    expect(readState(adapter).pending).toEqual([]);
  });

  it('stages inbound events durably before acknowledging and deduplicates retries', async () => {
    const event = makeEvent({ id: 'stage-1' });
    const { adapter, plane, port } = await startHarness({ events: [event] });
    const first = await post(port, { id: 'stage-1' });
    expect(first.status).toBe(200);
    const staged = readState(adapter);
    expect(staged.pending).toHaveLength(1);
    expect(staged.pending[0]!.eventId).toBe(`msteams:${event.eventId}`);
    expect(staged.pending[0]!.event).toMatchObject({
      accountGeneration: 1,
      platformEventId: `msteams:${event.eventId}`,
      senderId: ALLOWED_SENDER,
      text: 'hello',
      attachments: [],
    });
    const duplicate = await post(port, { id: 'stage-1' });
    expect(duplicate.status).toBe(200);
    expect(readState(adapter).pending).toHaveLength(1);

    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    expect(plane.admitted[0]!.platformEventId).toBe(`msteams:${event.eventId}`);
    const settled = await post(port, { id: 'stage-1' });
    expect(settled.status).toBe(200);
    expect(readState(adapter).pending).toEqual([]);
    expect(readState(adapter).recent).toContain(`msteams:${event.eventId}`);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
  });

  it('returns 503 and rolls back when durable persistence fails', async () => {
    const event = makeEvent({ id: 'persist-1' });
    const { adapter, port, logs } = await startHarness({ events: [event] });
    const store = (
      adapter as unknown as { store: { save: (state: unknown) => void } }
    ).store;
    const originalSave = store.save.bind(store);
    let fail = true;
    store.save = (state: unknown) => {
      if (fail) throw new Error('disk full');
      originalSave(state);
    };
    const failed = await post(port, { id: 'persist-1' });
    expect(failed.status).toBe(503);
    expect(readState(adapter).pending).toEqual([]);
    expect(logs.some((line) => line.includes('disk full'))).toBe(true);
    // The rollback means the same retry can still be staged after recovery.
    fail = false;
    const retried = await post(port, { id: 'persist-1' });
    expect(retried.status).toBe(200);
    expect(readState(adapter).pending).toHaveLength(1);
  });

  it('refuses with 503 when pending is full and logs once without dropping', async () => {
    const events: TeamsInboundEvent[] = [];
    for (let i = 0; i <= MANAGED_TEAMS_PENDING_LIMIT; i += 1) {
      events.push(makeEvent({ id: `fill-${i}` }));
    }
    const { adapter, port, logs } = await startHarness({ events });
    for (let i = 0; i < MANAGED_TEAMS_PENDING_LIMIT; i += 1) {
      expect((await post(port, { id: `fill-${i}` })).status).toBe(200);
    }
    expect(readState(adapter).pending).toHaveLength(
      MANAGED_TEAMS_PENDING_LIMIT,
    );
    expect(
      (await post(port, { id: `fill-${MANAGED_TEAMS_PENDING_LIMIT}` })).status,
    ).toBe(503);
    expect(
      (await post(port, { id: `fill-${MANAGED_TEAMS_PENDING_LIMIT}` })).status,
    ).toBe(503);
    expect(
      logs.filter((line) => line.includes('pending claim table is full')),
    ).toHaveLength(1);
    expect(readState(adapter).pending).toHaveLength(
      MANAGED_TEAMS_PENDING_LIMIT,
    );
  });

  it('stops listening, stops persisting and skips channel disconnect on ownership loss', async () => {
    const event = makeEvent({ id: 'owner-1' });
    const { adapter, plane, port, compromise } = await startHarness({
      events: [event],
    });
    expect((await post(port, { id: 'owner-1' })).status).toBe(200);
    const before = readFileSync(adapter.stateFile, 'utf8');
    compromise!();
    await expect(post(port, { id: 'owner-1' })).rejects.toThrow();
    await adapter.disconnect();
    expect(plane.disconnected).toBe(0);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(before);
  });

  it('disconnect closes idle keep-alive sockets promptly', async () => {
    const { adapter, port } = await startHarness();
    const socket = netConnect(port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const finished = await Promise.race([
      adapter.disconnect().then(() => true),
      delay(1_000).then(() => false),
    ]);
    expect(finished).toBe(true);
    socket.destroy();
  });
});

describe('ManagedTeamsAdapter inbound policy', () => {
  it('skips group events when groupPolicy is disabled or unconfigured', async () => {
    const groupEvent = makeGroupEvent('group-1');
    const { adapter, port, logs } = await startHarness({
      events: [groupEvent],
      config: { groupPolicy: 'open' },
      rawConfig: {},
    });
    expect((await post(port, { id: 'group-1' })).status).toBe(200);
    expect(readState(adapter).pending).toEqual([]);
    expect(
      logs.some((line) => line.includes('group messages are disabled')),
    ).toBe(true);
  });

  it('fails closed when groupPolicy allowlist does not list the chat', async () => {
    const groupEvent = makeGroupEvent('group-2');
    const { adapter, port, logs } = await startHarness({
      events: [groupEvent],
      config: { groupPolicy: 'allowlist', groups: { '*': {} } },
      rawConfig: { groupPolicy: 'allowlist' },
    });
    expect((await post(port, { id: 'group-2' })).status).toBe(200);
    expect(readState(adapter).pending).toEqual([]);
    expect(
      logs.some((line) =>
        line.includes('not in the configured groups allowlist'),
      ),
    ).toBe(true);
  });

  it('admits allowlisted group mentions under sender and group rules without the private policy gate', async () => {
    const groupEvent = makeGroupEvent('group-3');
    const { adapter, port, plane } = await startHarness({
      events: [groupEvent],
      config: {
        groupPolicy: 'allowlist',
        allowedUsers: [],
        groups: {
          'msteams:tenant-a:group-3': {
            senders: 'allowlist',
            allowedUsers: [ALLOWED_SENDER],
          },
        },
      },
      rawConfig: { groupPolicy: 'allowlist' },
    });
    expect((await post(port, { id: 'group-3' })).status).toBe(200);
    expect(readState(adapter).pending).toHaveLength(1);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
  });

  it('rejects a group sender outside the per-group allowlist', async () => {
    const groupEvent = makeGroupEvent('group-4');
    const { adapter, port, logs } = await startHarness({
      events: [groupEvent],
      config: {
        groupPolicy: 'open',
        groups: {
          'msteams:tenant-a:group-4': {
            senders: 'allowlist',
            allowedUsers: ['msteams:tenant-a:someone-else'],
          },
        },
      },
      rawConfig: { groupPolicy: 'open' },
    });
    expect((await post(port, { id: 'group-4' })).status).toBe(200);
    expect(readState(adapter).pending).toEqual([]);
    expect(
      logs.some((line) => line.includes('not in the group allowedUsers')),
    ).toBe(true);
  });

  it('fails closed on malformed group configuration', async () => {
    const configs: Array<
      [string, Record<string, unknown>, Record<string, unknown>]
    > = [
      [
        'group-malformed-1',
        {
          groupPolicy: 'allowlist',
          groups: { 'msteams:tenant-a:group-malformed-1': 'not-an-object' },
        },
        { groupPolicy: 'allowlist' },
      ],
      [
        'group-malformed-2',
        { groupPolicy: 'open', groups: ['not-an-object'] },
        { groupPolicy: 'open', groups: ['not-an-object'] },
      ],
      [
        'group-malformed-3',
        {
          groupPolicy: 'allowlist',
          groups: {
            '*': { senders: 'allowlist', allowedUsers: [ALLOWED_SENDER] },
            'msteams:tenant-a:group-malformed-3': {
              senders: 'allowlist',
              allowedUsers: null,
            },
          },
        },
        { groupPolicy: 'allowlist' },
      ],
    ];
    for (const [id, config, rawConfig] of configs) {
      const groupEvent = makeGroupEvent(id);
      const { adapter, port, logs } = await startHarness({
        events: [groupEvent],
        config,
        rawConfig,
      });
      expect((await post(port, { id })).status).toBe(200);
      expect(readState(adapter).pending).toEqual([]);
      expect(
        logs.some((line) => line.includes('group configuration is malformed')),
      ).toBe(true);
      await adapter.disconnect();
    }
  });

  it('applies groupPolicy instead of the private allowedUsers list to group messages', async () => {
    const groupEvent = makeGroupEvent('group-5');
    const { adapter, port, plane, logs } = await startHarness({
      events: [groupEvent],
      config: {
        groupPolicy: 'open',
        allowedUsers: ['msteams:tenant-a:someone-else'],
      },
      rawConfig: { groupPolicy: 'open' },
    });
    expect((await post(port, { id: 'group-5' })).status).toBe(200);
    expect(readState(adapter).pending).toHaveLength(1);
    await adapter.tick();
    expect(plane.admitted).toHaveLength(1);
    expect(logs.some((line) => line.includes('channel sender policy'))).toBe(
      false,
    );
  });

  it('skips unauthorized private senders', async () => {
    const event = makeEvent({ id: 'private-1', aadObjectId: 'intruder' });
    const { adapter, port, logs } = await startHarness({ events: [event] });
    expect((await post(port, { id: 'private-1' })).status).toBe(200);
    expect(readState(adapter).pending).toEqual([]);
    expect(readState(adapter).recent).toHaveLength(1);
    expect(logs.some((line) => line.includes('channel sender policy'))).toBe(
      true,
    );
  });
});

describe('ManagedTeamsAdapter outbound delivery', () => {
  function stagedReplyContext(event: TeamsInboundEvent) {
    return teamsInboundToManagedEvent('teams', event).replyContext;
  }
  const accepted = (
    deliveryId = 'delivery-1',
    providerMessageId = 'receipt-1',
  ) => ({
    deliveryId,
    receipt: {
      outcome: 'accepted' as const,
      ordinal: 0,
      providerMessageId,
      acceptedAt: 1700000000000,
    },
  });

  it('recovers pending admission and replies after restart', async () => {
    const event = makeEvent({ id: 'restart-1' });
    const plane1 = new FakeControlPlane();
    const first = await startHarness({ plane: plane1, events: [event] });
    expect((await post(first.port, { id: 'restart-1' })).status).toBe(200);
    const replyContext = stagedReplyContext(event);
    await first.adapter.disconnect();
    expect(plane1.disconnected).toBe(1);

    const plane2 = new FakeControlPlane();
    plane2.pushDelivery(replyContext, [
      { ordinal: 0, text: 'recovered reply' },
    ]);
    const second = await startHarness({ plane: plane2 });
    await second.adapter.tick();
    expect(plane2.admitted).toHaveLength(1);
    expect(plane2.admitted[0]!.platformEventId).toBe(
      `msteams:${event.eventId}`,
    );
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.text).toBe('recovered reply');
    expect(second.sent[0]!.target).toEqual(event.target);
    expect(plane2.receipts).toEqual([accepted()]);
  });

  it('rejects forged or malformed reply target snapshots without sending', async () => {
    const event = makeEvent({ id: 'target-1' });
    const valid = stagedReplyContext(event) as unknown as {
      eventId: string;
      senderId: string;
      isGroup: boolean;
      target: {
        chatId: string;
        threadId?: string;
        reference: Record<string, unknown>;
      };
    };
    const withRef = (reference: Record<string, unknown>) => ({
      ...valid,
      target: {
        ...valid.target,
        reference: { ...valid.target.reference, ...reference },
      },
    });
    const tampered: unknown[] = [
      { ...valid, extra: true },
      {
        ...valid,
        target: { ...valid.target, chatId: 'msteams:other-tenant:chat-1' },
      },
      withRef({ agent: { id: '28:other' } }),
      withRef({ serviceUrl: 'https://evil.example/' }),
      withRef({ conversation: { id: 'chat-other' } }),
    ];
    for (const [index, replyContext] of tampered.entries()) {
      const plane = new FakeControlPlane();
      const harness = await startHarness({ plane });
      plane.pushDelivery(
        replyContext,
        [{ ordinal: 0, text: 'blocked' }],
        `d-${index}`,
      );
      await harness.adapter.tick();
      expect(harness.sent).toEqual([]);
      expect(plane.receipts).toEqual([
        { deliveryId: `d-${index}`, receipt: { outcome: 'rejected' } },
      ]);
      await harness.adapter.disconnect();
    }
  });

  it('rechecks the sender policy before replying', async () => {
    const event = makeEvent({ id: 'policy-1' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({
      plane,
      config: { allowedUsers: ['msteams:tenant-a:someone-else'] },
    });
    plane.pushDelivery(stagedReplyContext(event), [
      { ordinal: 0, text: 'blocked' },
    ]);
    await harness.adapter.tick();
    expect(harness.sent).toEqual([]);
    expect(plane.receipts[0]!.receipt).toEqual({ outcome: 'rejected' });
  });

  it('rejects blank and oversized segments deterministically without sending', async () => {
    const event = makeEvent({ id: 'reject-1' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({ plane });
    const context = stagedReplyContext(event);
    plane.pushDelivery(context, [{ ordinal: 0, text: '   \n\t ' }], 'd-blank');
    plane.pushDelivery(
      context,
      [{ ordinal: 0, text: 'x'.repeat(64 * 1024 + 1) }],
      'd-big',
    );
    await harness.adapter.tick();
    expect(harness.sent).toEqual([]);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-blank', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-big', receipt: { outcome: 'rejected' } },
    ]);
  });

  it('sends multi-chunk replies in order and reports the last receipt', async () => {
    const event = makeEvent({ id: 'chunks-1' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({ plane });
    const text = 'a'.repeat(30_000);
    plane.pushDelivery(stagedReplyContext(event), [{ ordinal: 0, text }]);
    await harness.adapter.tick();
    expect(harness.sent.length).toBeGreaterThan(1);
    for (const item of harness.sent) {
      expect(Buffer.byteLength(item.text, 'utf8')).toBeLessThanOrEqual(
        12 * 1024,
      );
      expect(item.target).toEqual(event.target);
    }
    expect(harness.sent.map((item) => item.text).join('')).toBe(text);
    expect(plane.receipts).toEqual([
      accepted('delivery-1', `receipt-${harness.sent.length}`),
    ]);
  });

  it('stops sending remaining chunks and reports unknown when ownership is lost mid-send', async () => {
    const event = makeEvent({ id: 'lost-1' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({ plane });
    harness.setSendImpl(async (_target, _text, callIndex) => {
      if (callIndex === 1) harness.compromise!();
      return `receipt-${callIndex}`;
    });
    plane.pushDelivery(stagedReplyContext(event), [
      { ordinal: 0, text: 'a'.repeat(13 * 1024) },
    ]);
    await harness.adapter.tick();
    expect(harness.sent).toHaveLength(1);
    expect(plane.receipts).toEqual([
      { deliveryId: 'delivery-1', receipt: { outcome: 'unknown' } },
    ]);
  });

  it('keeps the accepted receipt when normal shutdown happens during the last chunk', async () => {
    const event = makeEvent({ id: 'stop-last' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({ plane });
    harness.setSendImpl(async (_target, _text, callIndex) => {
      if (callIndex === 2) {
        (harness.adapter as unknown as { stop: () => void }).stop();
      }
      return `receipt-${callIndex}`;
    });
    plane.pushDelivery(stagedReplyContext(event), [
      { ordinal: 0, text: 'a'.repeat(13 * 1024) },
    ]);
    await harness.adapter.tick();
    expect(harness.sent).toHaveLength(2);
    expect(plane.receipts).toEqual([accepted('delivery-1', 'receipt-2')]);
  });

  it('reports unknown when the first or a later chunk fails or lacks a receipt', async () => {
    const event = makeEvent({ id: 'fail-1' });
    const context = stagedReplyContext(event);
    for (const mode of ['first', 'later', 'empty-receipt'] as const) {
      const plane = new FakeControlPlane();
      const harness = await startHarness({ plane });
      const text = 'b'.repeat(30_000);
      plane.pushDelivery(context, [{ ordinal: 0, text }]);
      harness.setSendImpl(async (_target, _text, callIndex) => {
        if (mode === 'first' && callIndex === 1) throw new Error('network');
        if (mode === 'later' && callIndex === 2) throw new Error('network');
        if (mode === 'empty-receipt' && callIndex === 1) return '';
        return `receipt-${callIndex}`;
      });
      await harness.adapter.tick();
      expect(plane.receipts).toEqual([
        { deliveryId: 'delivery-1', receipt: { outcome: 'unknown' } },
      ]);
      await harness.adapter.disconnect();
    }
  });

  it('replays a transient orphan receipt without resending or blocking later deliveries', async () => {
    const event = makeEvent({ id: 'orphan-1' });
    const plane = new FakeControlPlane();
    const harness = await startHarness({ plane });
    const context = stagedReplyContext(event);
    plane.receiptFailures = 1;
    plane.pushDelivery(context, [{ ordinal: 0, text: 'first' }], 'd-1');
    await harness.adapter.tick();
    expect(harness.sent).toHaveLength(1);
    expect(
      harness.logs.some((line) => line.includes('could not be reported')),
    ).toBe(true);
    plane.pushDelivery(context, [{ ordinal: 0, text: 'second' }], 'd-2');
    await harness.adapter.tick();
    expect(harness.sent).toHaveLength(2);
    expect(harness.sent.map((item) => item.text)).toEqual(['first', 'second']);
    expect(plane.receipts).toEqual([
      accepted('d-1', 'receipt-1'),
      accepted('d-2', 'receipt-2'),
    ]);
    expect(readState(harness.adapter).outbound).toEqual([]);
  });
});

describe('real Teams ingress authentication boundary', () => {
  it('rejects an unsigned webhook with 401 without calling acceptInbound', async () => {
    const acceptInbound = vi.fn(async () => undefined);
    const ingress = createManagedTeamsIngress(
      'teams',
      credentials,
      acceptInbound,
    );
    const response = await ingress.handleWebhook({
      headers: {},
      body: {
        type: 'message',
        id: 'unsigned-1',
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
      },
    });
    expect(response.status).toBe(401);
    expect(acceptInbound).not.toHaveBeenCalled();
  });
});
