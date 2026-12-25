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
import type { LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

type ModelInput = Parameters<typeof runHostedHarnessTextTurn>[0];

describe('saved model requests', () => {
  useHostedTextSession();

  it('saves the history of a Turn as message IDs and resumes from them', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const status = async () =>
      (
        await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId)
      ).body;
    const send = (text: string, promptId: string) => {
      const prompt = [{ type: 'text', text }];
      return headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
    };
    await send('first question', '88888888-8888-4888-8888-888888888888');
    await vi.waitFor(
      async () => expect((await status()).hasActivePrompt).toBe(false),
      { timeout: settleTimeoutMs() },
    );

    let prepared!: LlmPreparedRequest;
    state.model.mockImplementationOnce(async (call) => {
      const input = call as unknown as ModelInput;
      const history = [
        ...input.history.flatMap(({ message }) => (message ? [message] : [])),
        { role: 'user', parts: [{ text: 'second question' }] },
      ];
      expect(history).toHaveLength(3);
      prepared = {
        request: { model: 'fixture', contents: history, config: {} },
        history,
        completedToolCallIds: [],
        routeSelector: 'openai:fixture',
        providerPin: 'a'.repeat(64),
        promptTokensForClamp: 0,
      };
      await input.modelScope!.beginMainAttempt(
        'fixture',
        await input.prepareModel!(prepared, 0, false, undefined),
      );
      throw new HostedToolRecoveryRequiredError('interrupted');
    });
    const publish = vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'publish',
    );
    await send('second question', PROMPT_ID);
    await vi.waitFor(
      async () => expect((await status()).recoveryBlocked).toBe(true),
      { timeout: settleTimeoutMs() },
    );
    const saved = publish.mock.calls.find(
      ([kind]) => kind === 'hosted-model-request',
    )![1];
    expect(JSON.parse(saved.toString()).prepared.history).toEqual(
      Array.from({ length: 3 }, () => [expect.any(String)]),
    );

    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    await headers(supertest(await app()).post(`/session/${SESSION_ID}/load`))
      .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
      .expect(200);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(3), {
      timeout: settleTimeoutMs(),
    });
    // The live history also carries in-memory marks that are never saved.
    const resumed = state.model.mock.calls[2]![0] as unknown as ModelInput;
    expect(resumed.resumeModel?.prepared).toEqual(
      JSON.parse(JSON.stringify(prepared)),
    );
  });
});
