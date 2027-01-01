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
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedTurnSettings } from '@qwen-code/qwen-code-core/managed-runtime/managed-turn-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';

describe('Hosted Harness Turn settings', () => {
  useHostedTextSession();

  const published = (text: string) =>
    LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    }).publish('managed-host-instructions', Buffer.from(text));

  it('keeps the settings a prompt was accepted with', async () => {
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
      hostInstructionsRef: await published('ALPHA_RULES'),
      disabledSkills: ['data-tools:export', 'loop'],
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
    const gamma = {
      ...request,
      shellEnvironment: { PROJECT_ID: 'gamma' },
      hostInstructionsRef: await published('GAMMA_RULES'),
    };
    const beta = {
      ...request,
      shellEnvironment: { PROJECT_ID: 'beta' },
      hostInstructionsRef: await published('BETA_RULES'),
      disabledSkills: ['loop'],
    };
    const {
      shellEnvironment: _environment,
      hostInstructionsRef: _instructions,
      disabledSkills: _skills,
      ...without
    } = request;
    const conflicts = [
      { ...request, shellEnvironment: beta.shellEnvironment },
      { ...request, hostInstructionsRef: beta.hostInstructionsRef },
      { ...request, hostInstructionsRef: undefined },
      { ...request, shellEnvironment: undefined },
      { ...request, disabledSkills: beta.disabledSkills },
      { ...request, disabledSkills: undefined },
    ];

    for (const change of [
      { shellEnvironment: { PATH: '/tmp' } },
      {
        hostInstructionsRef: {
          ...request.hostInstructionsRef,
          kind: 'managed-user-instructions',
        },
      },
      { hostInstructionsRef: 'ALPHA_RULES' },
      { disabledSkills: 'loop' },
      { disabledSkills: ['two words'] },
      { disabledSkills: ['x'.repeat(129)] },
      { disabledSkills: Array(129).fill('loop') },
    ]) {
      const refused = await send({ ...request, ...change });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('invalid_hosted_turn_settings');
    }
    await send(request).expect(202);
    await idle();
    for (const conflict of conflicts) await send(conflict).expect(409);
    await send(request).expect(202);
    // A second Turn on the same live Session must replace the cached text.
    await send({ ...gamma, promptId: randomUUID() }).expect(202);
    await idle();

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
    for (const conflict of conflicts) await send(conflict).expect(409);
    await send(request).expect(202);
    await send({ ...beta, promptId: randomUUID() }).expect(202);
    await idle();
    // An empty list is the same as none.
    const none = { ...without, promptId: randomUUID() };
    await send({ ...none, disabledSkills: [] }).expect(202);
    await idle();
    await send(none).expect(202);
    await idle();
    const transcript = await readFile(
      path.join(state.root, `${SESSION_ID}.jsonl`),
      'utf8',
    );
    expect(transcript).not.toMatch(/ALPHA_RULES|BETA_RULES|GAMMA_RULES/);
    expect(
      state.model.mock.calls.map(([input]) => ({
        text: input.hostInstructions,
        ...(input.toolTurn as unknown as { turnSettings: ManagedTurnSettings })
          .turnSettings,
      })),
    ).toEqual(
      [request, gamma, beta, undefined].map((sent) => ({
        text:
          sent &&
          (sent === request
            ? 'ALPHA_RULES'
            : sent === gamma
              ? 'GAMMA_RULES'
              : 'BETA_RULES'),
        shellEnvironment: sent?.shellEnvironment,
        hostInstructionsRef: sent?.hostInstructionsRef,
        disabledSkills: sent?.disabledSkills,
      })),
    );
  });
});
