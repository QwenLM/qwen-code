/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { HostedSession } from './session-state.js';
import { registerHostedCancellationRoutes } from './turn-cancellation.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const CLIENT_ID = 'client-1';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';

function createSession(active?: HostedSession['active']): HostedSession {
  return {
    clientId: CLIENT_ID,
    active,
  } as unknown as HostedSession;
}

describe('POST /session/:id/user-messages:send-now', () => {
  it('triggers sendQueuedUserMessagesNow for an active turn with matching client id or unattached cross-replica call', async () => {
    const app = express();
    app.use(express.json());
    const sendQueuedUserMessagesNow = vi.fn(() => true);
    const sessions = new Map<string, HostedSession>([
      [
        SESSION_ID,
        createSession({
          promptId: PROMPT_ID,
          digest: 'digest',
          abort: new AbortController(),
          sendQueuedUserMessagesNow,
        }),
      ],
    ]);
    registerHostedCancellationRoutes(app, sessions);

    const attached = await supertest(app)
      .post(`/session/${SESSION_ID}/user-messages:send-now`)
      .set('X-Qwen-Client-Id', CLIENT_ID)
      .send({});
    expect(attached.status).toBe(200);
    expect(attached.body).toEqual({ sessionId: SESSION_ID, requested: true });

    const unattached = await supertest(app)
      .post(`/session/${SESSION_ID}/user-messages:send-now`)
      .send({});
    expect(unattached.status).toBe(200);
    expect(unattached.body).toEqual({ sessionId: SESSION_ID, requested: true });
    expect(sendQueuedUserMessagesNow).toHaveBeenCalledTimes(2);
  });

  it('rejects a foreign client id and reports requested=false when idle or non-abortable', async () => {
    const app = express();
    app.use(express.json());
    const sessions = new Map<string, HostedSession>([
      [SESSION_ID, createSession(undefined)],
    ]);
    registerHostedCancellationRoutes(app, sessions);

    const foreign = await supertest(app)
      .post(`/session/${SESSION_ID}/user-messages:send-now`)
      .set('X-Qwen-Client-Id', 'foreign-client')
      .send({});
    expect(foreign.status).toBe(404);

    const idle = await supertest(app)
      .post(`/session/${SESSION_ID}/user-messages:send-now`)
      .set('X-Qwen-Client-Id', CLIENT_ID)
      .send({});
    expect(idle.status).toBe(200);
    expect(idle.body).toEqual({ sessionId: SESSION_ID, requested: false });

    const sendQueuedUserMessagesNow = vi.fn(() => true);
    sessions.set(
      SESSION_ID,
      createSession({
        promptId: PROMPT_ID,
        digest: 'digest',
        abort: new AbortController(),
        nonAbortable: 'file_rewind',
        sendQueuedUserMessagesNow,
      }),
    );
    const nonAbortable = await supertest(app)
      .post(`/session/${SESSION_ID}/user-messages:send-now`)
      .set('X-Qwen-Client-Id', CLIENT_ID)
      .send({});
    expect(nonAbortable.status).toBe(200);
    expect(nonAbortable.body).toEqual({
      sessionId: SESSION_ID,
      requested: false,
    });
    expect(sendQueuedUserMessagesNow).not.toHaveBeenCalled();
  });
});
