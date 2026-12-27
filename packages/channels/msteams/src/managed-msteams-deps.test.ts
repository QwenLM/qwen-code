/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adapterArgs: [] as unknown[][],
  continueCalls: [] as Array<{ appId: string; reference: unknown }>,
  authorizeCalls: 0,
  processCalls: 0,
  sendActivity: null as null | ((activity: unknown) => Promise<unknown>),
  authorize: null as
    | null
    | ((request: { user?: unknown }, next: (error?: unknown) => void) => void),
}));

vi.mock('@microsoft/agents-hosting', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@microsoft/agents-hosting')>();
  class FakeCloudAdapter {
    onTurnError?: unknown;
    constructor(...args: unknown[]) {
      mocks.adapterArgs.push(args);
    }
    async continueConversation(
      appId: string,
      reference: unknown,
      callback: (turn: unknown) => Promise<void>,
    ): Promise<void> {
      mocks.continueCalls.push({ appId, reference });
      await callback({
        sendActivity: async (activity: unknown) => {
          if (!mocks.sendActivity) throw new Error('no send configured');
          return mocks.sendActivity(activity);
        },
      });
    }
    async authorizeRequest(
      request: { user?: unknown },
      _response: unknown,
      next: (error?: unknown) => void,
    ): Promise<void> {
      mocks.authorizeCalls += 1;
      if (mocks.authorize) {
        mocks.authorize(request, next);
        return;
      }
      next(new Error('missing authorization header'));
    }
    async process(
      _request: unknown,
      _response: unknown,
      handler: (context: {
        activity: Record<string, unknown>;
      }) => Promise<void>,
    ): Promise<void> {
      mocks.processCalls += 1;
      await handler({ activity: { type: 'message' } });
    }
  }
  return { ...original, CloudAdapter: FakeCloudAdapter };
});

import type { Activity } from '@microsoft/agents-activity';
import {
  createManagedTeamsDeps,
  createManagedTeamsIngress,
  createManagedTeamsMessenger,
} from './managed-msteams-deps.js';
import type { TeamsCredentials, TeamsTarget } from './types.js';

const credentials: TeamsCredentials = {
  appId: 'teams-bot',
  appPassword: 'synthetic-teams-secret',
  tenantId: 'tenant-a',
};

function target(): TeamsTarget {
  return {
    chatId: 'msteams:tenant-a:chat-1',
    threadId: 'thread-9',
    reference: {
      channelId: 'msteams',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: 'chat-1;messageid=thread-9' },
      agent: { id: '28:teams-bot' },
    },
  };
}

beforeEach(() => {
  mocks.adapterArgs = [];
  mocks.continueCalls = [];
  mocks.authorizeCalls = 0;
  mocks.processCalls = 0;
  mocks.sendActivity = null;
  mocks.authorize = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('managed Microsoft Teams production deps', () => {
  it('constructs the SDK adapter with isolated bot credentials and the Teams service URL validator', async () => {
    mocks.sendActivity = async () => ({ id: 'receipt-1' });
    const messenger = createManagedTeamsMessenger(credentials);
    const replyTarget = target();
    const sent = await messenger.sendMessage(replyTarget, 'hello');
    expect(sent).toBe('receipt-1');
    expect(mocks.adapterArgs).toHaveLength(1);
    const args = mocks.adapterArgs[0]!;
    const config = args[0] as {
      connections: Map<string, Record<string, unknown>>;
      connectionsMap: Array<Record<string, string>>;
    };
    expect(config.connections.get('serviceConnection')).toEqual({
      clientId: credentials.appId,
      clientSecret: credentials.appPassword,
      tenantId: credentials.tenantId,
      validateIssuer: true,
    });
    expect(config.connectionsMap).toEqual([
      { serviceUrl: '*', connection: 'serviceConnection' },
    ]);
    expect(args[3]).toEqual({ validateServiceUrl: true });
    const validator = args[4] as {
      enabled: boolean;
      isAllowed(input: string): boolean;
    };
    expect(validator.enabled).toBe(true);
    expect(validator.isAllowed('https://smba.trafficmanager.net/amer/')).toBe(
      true,
    );
    expect(validator.isAllowed('https://evil.example/')).toBe(false);

    expect(mocks.continueCalls).toHaveLength(1);
    expect(mocks.continueCalls[0]!.appId).toBe(credentials.appId);
    expect(mocks.continueCalls[0]!.reference).toEqual(replyTarget.reference);
    expect(mocks.continueCalls[0]!.reference).not.toBe(replyTarget.reference);
  });

  it('sends each chunk as plain Teams text with the thread reply correlation', async () => {
    const activities: Activity[] = [];
    mocks.sendActivity = async (activity) => {
      activities.push(activity as Activity);
      return { id: `receipt-${activities.length}` };
    };
    const messenger = createManagedTeamsMessenger(credentials);
    await messenger.sendMessage(target(), 'a reply');
    expect(activities).toHaveLength(1);
    const activity = activities[0]!;
    expect(activity.type).toBe('message');
    expect(activity.text).toBe('a reply');
    expect(activity.textFormat).toBe('plain');
    expect(activity.replyToId).toBe('thread-9');
  });

  it('treats a missing receipt id as an unknown delivery failure', async () => {
    const messenger = createManagedTeamsMessenger(credentials);
    for (const receipt of [{}, { id: '' }, null, undefined]) {
      mocks.sendActivity = async () => receipt;
      await expect(messenger.sendMessage(target(), 'hello')).rejects.toThrow(
        /did not return a message receipt/,
      );
    }
  });

  it('keeps SDK JWT authentication on the ingress path and rejects unsigned requests', async () => {
    const acceptInbound = vi.fn(async () => undefined);
    const ingress = createManagedTeamsIngress(
      'teams',
      credentials,
      acceptInbound,
    );
    const response = await ingress.handleWebhook({
      headers: {},
      body: { type: 'message', id: 'm-1', channelId: 'msteams' },
    });
    expect(response.status).toBe(401);
    expect(mocks.authorizeCalls).toBe(1);
    expect(mocks.processCalls).toBe(0);
    expect(acceptInbound).not.toHaveBeenCalled();
    expect(mocks.adapterArgs).toHaveLength(1);
    const args = mocks.adapterArgs[0]!;
    expect(
      (args[0] as { connections: Map<string, unknown> }).connections.get(
        'serviceConnection',
      ),
    ).toEqual({
      clientId: credentials.appId,
      clientSecret: credentials.appPassword,
      tenantId: credentials.tenantId,
      validateIssuer: true,
    });
    expect(args[4]).toMatchObject({ enabled: true });
  });

  it('only runs SDK processing after successful authorization', async () => {
    mocks.authorize = (request, next) => {
      request.user = { aud: credentials.appId };
      next();
    };
    const acceptInbound = vi.fn(async () => undefined);
    const ingress = createManagedTeamsIngress(
      'teams',
      credentials,
      acceptInbound,
    );
    const response = await ingress.handleWebhook({
      headers: { authorization: 'Bearer signed' },
      body: { type: 'message', id: 'm-1', channelId: 'msteams' },
    });
    expect(response.status).toBe(200);
    expect(mocks.authorizeCalls).toBe(1);
    expect(mocks.processCalls).toBe(1);
    expect(acceptInbound).not.toHaveBeenCalled();
  });

  it('uses the bound credentials from createManagedTeamsDeps', async () => {
    mocks.sendActivity = async () => ({ id: 'receipt-1' });
    const deps = createManagedTeamsDeps(credentials);
    const messenger = deps.createMessenger({
      appId: 'other-bot',
      appPassword: 'other-secret',
      tenantId: 'other-tenant',
    });
    await messenger.sendMessage(target(), 'hi');
    const config = mocks.adapterArgs[0]![0] as {
      connections: Map<string, Record<string, unknown>>;
    };
    expect(config.connections.get('serviceConnection')).toMatchObject({
      clientId: credentials.appId,
      clientSecret: credentials.appPassword,
      tenantId: credentials.tenantId,
    });
  });

  it('deps.lock creates the directory 0700 and a second acquire refuses', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'msteams-lock-'));
    const dir = join(parent, 'state-dir');
    const deps = createManagedTeamsDeps();
    const release = await deps.lock(dir, () => {});
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await expect(deps.lock(dir, () => {})).rejects.toThrow();
    await release();
    rmSync(parent, { recursive: true, force: true });
  });
});
