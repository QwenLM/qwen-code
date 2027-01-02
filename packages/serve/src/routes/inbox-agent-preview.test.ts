/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentPreviewRoutes } from './inbox-agent-preview.js';

it('requires both gates and previews only authorized current local facts', async ({
  onTestFinished,
}) => {
  const app = express();
  app.use(express.json());
  const event = {
    id: 'e',
    version: '1',
    kind: 'turn_completed',
    workspaceId: 'w',
    sessionId: 's',
    summary: 'not returned',
    occurredAt: 1,
  };
  const snapshot = vi.fn(() => ({ workspaceIds: ['w'], facts: [{ event }] }));
  const settings = {
    workspaceIds: ['w'],
    mode: 'automatic',
    instructions: '',
    policies: [
      {
        id: 'p',
        workspaceIds: ['w'],
        enabled: true,
        eventKinds: ['turn_completed'],
        mode: 'observe',
        instructions: '',
        allowedPlaybooks: [],
        allowedActions: [],
      },
    ],
  } as const;
  registerInboxAgentPreviewRoutes(app, {
    runtimeToken: 'primary',
    strictGate: (req, res, next) => {
      if (req.headers['x-test']) next();
      else res.sendStatus(401);
    },
    snapshot,
    parseSettings: (value) =>
      JSON.stringify(value) === JSON.stringify(settings) ? settings : undefined,
  });
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  tagListener(server, { kind: 'primary' });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/daemon/inbox/agent/preview`;
  const body = { settings, eventRefs: [{ id: 'e', version: '1' }] };
  const post = (data: unknown = body, token = 'primary', pass = true) =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-test': pass ? '1' : '',
      },
      body: JSON.stringify(data),
    });
  expect((await post(body, 'primary', false)).status).toBe(401);
  expect((await post(body, 'other')).status).toBe(403);
  expect((await post({ ...body, extra: true })).status).toBe(400);
  expect((await post({ ...body, settings: {} })).status).toBe(400);
  expect(
    (await post({ ...body, eventRefs: [...body.eventRefs, ...body.eventRefs] }))
      .status,
  ).toBe(400);
  expect(snapshot).not.toHaveBeenCalled();
  const response = await post();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    matches: [{ eventId: 'e', policyIds: ['p'], mode: 'observe' }],
  });
  event.kind = 'pr_attention';
  expect((await post()).status).toBe(503);
  event.kind = 'turn_completed';
  event.version = '2';
  expect((await post()).status).toBe(409);
  event.workspaceId = 'other';
  expect((await post()).status).toBe(403);
  snapshot.mockReturnValueOnce({ workspaceIds: [], facts: [] });
  expect((await post()).status).toBe(403);
  snapshot.mockImplementationOnce(() => {
    throw new Error('offline');
  });
  expect((await post()).status).toBe(503);
});
