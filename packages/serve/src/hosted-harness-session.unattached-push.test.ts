/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { createHash } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

// The whole app, so the Session middleware runs before the push route.
describe.each([undefined, 'pod-a'])(
  'event push through the Session middleware, instance %s',
  (instance) => {
    useHostedTextSession();

    it('reaches a resident blocked Session without a client ID', async () => {
      const server = await app(true, instance);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: {
            ...store(),
            ...(instance && { writerToken: 'a'.repeat(32) }),
          },
          ...(instance && {
            harnessPlacement: {
              instanceId: instance,
              bootId: store().writerId,
              placementEpoch: 1,
            },
          }),
        })
        .expect(200);
      const clientId: string = created.body.clientId;
      state.model.mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError('interrupted'),
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      const admitted = await headers(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );
      const post = (path: string, id?: string, sessionId = SESSION_ID) => {
        const request = headers(
          supertest(server).post(`/session/${sessionId}${path}`),
        );
        if (id !== undefined) request.set('X-Qwen-Client-Id', id);
        return request.send({
          turnId: 'turn-1',
          promptId: PROMPT_ID,
          eventEpoch: admitted.body.eventEpoch,
          afterSequence: admitted.body.lastEventId,
        });
      };
      const notFound = { code: 'hosted_session_not_found' };

      for (const refused of [
        await post('/events/push', 'someone-else'),
        await post('/events/push', ''),
        await post('/events/push', undefined, PROMPT_ID),
        // Every other mutation still needs its client ID.
        await post('/prompt'),
      ]) {
        expect(refused.status).toBe(404);
        expect(refused.body).toMatchObject(notFound);
      }
      expect(state.ingestRequests).toEqual([]);

      expect((await post('/events/push')).status).toBe(202);
      await vi.waitFor(() =>
        expect(state.ingestRequests).toContainEqual(
          expect.objectContaining({
            turnId: 'turn-1',
            promptId: PROMPT_ID,
            end: 'recovery_blocked',
          }),
        ),
      );
    });
  },
);
