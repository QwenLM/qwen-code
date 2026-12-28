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
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';

describe('Hosted Harness Shell environment', () => {
  useHostedTextSession();

  const toolTurnEnvironments = () =>
    state.model.mock.calls.map(
      ([input]) =>
        (
          input.toolTurn as unknown as {
            shellEnvironment?: Record<string, string | null>;
          }
        ).shellEnvironment,
    );

  it('keeps the environment a prompt was accepted with', async () => {
    let server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(created.status).toBe(200);
    let clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'print the project' }];
    const request = {
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      shellEnvironment: { PROJECT_ID: 'alpha', REGION: null },
    };
    const send = (body: object) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send(body);
    const idle = () =>
      vi.waitFor(
        async () => {
          const result = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(result.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
    const beta = { ...request, shellEnvironment: { PROJECT_ID: 'beta' } };
    const { shellEnvironment: _omitted, ...without } = request;

    const refused = await send({
      ...request,
      shellEnvironment: { PATH: '/tmp' },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('invalid_hosted_shell_environment');
    await send(request).expect(202);
    await idle();
    await send(beta).expect(409);
    await send(without).expect(409);
    await send(request).expect(202);

    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(loaded.status).toBe(200);
    clientId = loaded.body.clientId as string;
    await send(beta).expect(409);
    await send(request).expect(202);
    await send({ ...beta, promptId: randomUUID() }).expect(202);
    await idle();
    await send({ ...without, promptId: randomUUID() }).expect(202);
    await idle();
    expect(toolTurnEnvironments()).toEqual([
      request.shellEnvironment,
      beta.shellEnvironment,
      undefined,
    ]);
  });
});
