/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

it('heals the id actually dispatched after a concurrent registration during the guard', async () => {
  const initial = {
    sessionId: 's-1',
    workspaceCwd: '/work/a',
    attached: true,
    clientId: 'client-1',
  };
  const ids: (string | null)[] = [];
  let registration = 1;
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    fetch: async (url, init) => {
      if (String(url).endsWith('/resume')) {
        registration++;
        return Response.json({
          ...initial,
          clientId: `client-${registration}`,
          state: {},
        });
      }
      expect(String(url)).toMatch(/\/prompt$/);
      const id = new Headers(init?.headers).get('x-qwen-client-id');
      ids.push(id);
      if (ids.length === 2) {
        return Response.json({ stopReason: 'end_turn' });
      }
      if (id === 'client-3') {
        return Response.json(
          { promptId: 'accepted', lastEventId: 0 },
          { status: 202 },
        );
      }
      return Response.json(
        {
          code: 'invalid_client_id',
          error: 'unknown client',
          sessionId: 's-1',
          clientId: id,
        },
        { status: 400 },
      );
    },
  });
  const session = new DaemonSessionClient({
    client,
    session: initial,
    maxPendingPromptsPerSession: 10,
  });
  const prompt = { prompt: [{ type: 'text' as const, text: 'hello' }] };
  const accepted = await session.submitPrompt(prompt, undefined, async (id) => {
    if (id === 'client-1') {
      await session.prompt(prompt);
    }
  });
  expect(accepted.promptId).toBe('accepted');
  expect(ids).toEqual(['client-1', 'client-2', 'client-2', 'client-3']);
  expect(session.clientId).toBe('client-3');
});

it('retries a late invalid_client_id with the registration healed by a second submit', async () => {
  const initial = {
    sessionId: 's-1',
    workspaceCwd: '/work/a',
    attached: true,
    clientId: 'client-1',
  };
  const ids: (string | null)[] = [];
  let resumes = 0;
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let dispatched!: () => void;
  const started = new Promise<void>((resolve) => {
    dispatched = resolve;
  });
  const invalid = () =>
    Response.json(
      {
        code: 'invalid_client_id',
        error: 'unknown client',
        sessionId: 's-1',
        clientId: 'client-1',
      },
      { status: 400 },
    );
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    fetch: async (url, init) => {
      if (String(url).endsWith('/resume')) {
        resumes++;
        return Response.json({ ...initial, clientId: 'client-2', state: {} });
      }
      expect(String(url)).toMatch(/\/prompt$/);
      const id = new Headers(init?.headers).get('x-qwen-client-id');
      ids.push(id);
      if (ids.length === 1) {
        dispatched();
        return held;
      }
      if (id === 'client-1') return invalid();
      return Response.json(
        { promptId: 'accepted', lastEventId: 0 },
        { status: 202 },
      );
    },
  });
  const session = new DaemonSessionClient({
    client,
    session: initial,
    maxPendingPromptsPerSession: 10,
  });
  const prompt = { prompt: [{ type: 'text' as const, text: 'hello' }] };
  const outer = session.submitPrompt(prompt);
  await started;
  await session.submitPrompt(prompt);
  expect(session.clientId).toBe('client-2');
  release(invalid());
  expect((await outer).promptId).toBe('accepted');
  expect(resumes).toBe(1);
  expect(ids).toEqual(['client-1', 'client-1', 'client-2', 'client-2']);
});
