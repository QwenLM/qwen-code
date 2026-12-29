/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Request, type RequestHandler } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { PromptLinkStore } from '../prompt-link-store.js';
import { setRequestOAuthSession } from '../remote-oauth/csrf.js';
import {
  parsePromptLinkSubmissionFields,
  registerPromptLinksRoutes,
} from './prompt-links.js';
import { classifyPromptRequest } from './session-prompt-admission.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

const passMutate = (): RequestHandler => (_req, _res, next) => next();
const safeBody = (req: Request): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};

async function startTestServer() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompt-links-route-'));
  tempDirs.push(dir);
  const storagePath = path.join(dir, 'prompt-links.json');
  const store = new PromptLinkStore({ storagePath });
  const app = express();
  app.use(express.json());
  // Test middleware mapping a synthetic header to an authenticated OAuth session.
  app.use((req, _res, next) => {
    const user = req.headers['x-test-oauth-user'];
    if (typeof user === 'string' && user.length > 0) {
      setRequestOAuthSession(req, {
        id: `sess-${user}`,
        providerId: 'github',
        providerType: 'github',
        subject: `sub-${user}`,
        displayName: user,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        idleExpiresAt: Date.now() + 3600_000,
      });
    }
    next();
  });
  registerPromptLinksRoutes(app, { store, mutate: passMutate, safeBody });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, store, storagePath };
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('prompt-links routes', () => {
  it('supports create, recipient fetch, event tracking, OAuth scoping, revoke, and delete', async () => {
    const { baseUrl, store } = await startTestServer();

    // Alice creates a link.
    const createRes = await fetch(`${baseUrl}/prompt-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-oauth-user': 'alice',
      },
      body: JSON.stringify({
        text: 'Check release notes',
        workspaceId: 'ws-a',
        maxUses: 1,
      }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const created = (await createRes.json()) as {
      link: { id: string; status: string };
    };
    const linkId = created.link.id;

    // Bob does not see Alice's link in list and cannot revoke or delete it.
    const bobList = await fetch(`${baseUrl}/prompt-links`, {
      headers: { 'x-test-oauth-user': 'bob' },
    });
    expect(bobList.status).toBe(200);
    expect(await bobList.json()).toMatchObject({
      links: [],
      currentActor: { kind: 'oauth', displayName: 'bob' },
    });

    const bobRevoke = await fetch(`${baseUrl}/prompt-links/${linkId}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-oauth-user': 'bob',
      },
      body: '{}',
    });
    expect(bobRevoke.status).toBe(403);

    // Bob CAN fetch the link as recipient and record open/apply.
    const fetchRes = await fetch(`${baseUrl}/prompt-links/${linkId}`, {
      headers: { 'x-test-oauth-user': 'bob' },
    });
    expect(fetchRes.status).toBe(200);
    const fetched = (await fetchRes.json()) as {
      link: {
        text: string;
        createdBy: { displayName?: string };
        events?: unknown;
      };
    };
    expect(fetched.link.text).toBe('Check release notes');
    expect(fetched.link.createdBy.displayName).toBe('alice');
    expect(fetched.link.events).toBeUndefined();

    const openRes = await fetch(`${baseUrl}/prompt-links/${linkId}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-oauth-user': 'bob',
      },
      body: JSON.stringify({ kind: 'opened', workspaceId: 'ws-a' }),
    });
    expect(openRes.status).toBe(200);

    // Wrong workspace scope on events returns 409 prompt_link_scope_mismatch.
    const wrongScopeRes = await fetch(
      `${baseUrl}/prompt-links/${linkId}/events`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-oauth-user': 'bob',
        },
        body: JSON.stringify({ kind: 'opened', workspaceId: 'ws-wrong' }),
      },
    );
    expect(wrongScopeRes.status).toBe(409);
    expect(await wrongScopeRes.json()).toMatchObject({
      code: 'prompt_link_scope_mismatch',
    });

    // Simulate admitted prompt recording sent with Bob's identity.
    await store.recordSent({
      id: linkId,
      actor: {
        kind: 'oauth',
        providerId: 'github',
        subject: 'sub-bob',
        displayName: 'bob',
      },
      sessionId: 'session-123',
      workspaceId: 'ws-a',
      workspaceCwd: '/repo/a',
      promptId: 'p-1',
      edited: false,
    });

    // Exhausted link returns 410 without leaking prompt text.
    const exhaustedRes = await fetch(`${baseUrl}/prompt-links/${linkId}`, {
      headers: { 'x-test-oauth-user': 'bob' },
    });
    expect(exhaustedRes.status).toBe(410);
    const exhaustedBody = (await exhaustedRes.json()) as Record<
      string,
      unknown
    >;
    expect(exhaustedBody['code']).toBe('prompt_link_exhausted');
    expect(exhaustedBody['text']).toBeUndefined();

    // Alice sees Bob's usage and session attribution.
    const aliceList = await fetch(`${baseUrl}/prompt-links`, {
      headers: { 'x-test-oauth-user': 'alice' },
    });
    const aliceBody = (await aliceList.json()) as {
      links: Array<{
        status: string;
        usageStage: string;
        sentCount: number;
        events: Array<{
          kind: string;
          sessionId?: string;
          actor: { displayName?: string };
        }>;
      }>;
    };
    expect(aliceBody.links).toHaveLength(1);
    expect(aliceBody.links[0].status).toBe('exhausted');
    expect(aliceBody.links[0].usageStage).toBe('sent');
    expect(aliceBody.links[0].events.at(-1)).toMatchObject({
      kind: 'sent',
      sessionId: 'session-123',
      actor: { displayName: 'bob' },
    });

    // Alice can delete her record.
    const delRes = await fetch(`${baseUrl}/prompt-links/${linkId}`, {
      method: 'DELETE',
      headers: { 'x-test-oauth-user': 'alice' },
    });
    expect(delRes.status).toBe(200);
    expect((await fetch(`${baseUrl}/prompt-links/${linkId}`)).status).toBe(404);
  });

  it('rejects invalid event kinds and invalid prompt submission fields', async () => {
    const { baseUrl } = await startTestServer();
    const badCreate = await fetch(`${baseUrl}/prompt-links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/slash-command' }),
    });
    expect(badCreate.status).toBe(400);

    const created = await (
      await fetch(`${baseUrl}/prompt-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Valid prompt' }),
      })
    ).json();
    const badEvent = await fetch(
      `${baseUrl}/prompt-links/${(created as { link: { id: string } }).link.id}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'sent' }),
      },
    );
    expect(badEvent.status).toBe(400);

    expect(
      parsePromptLinkSubmissionFields({ promptLinkId: 'bad!' }),
    ).toMatchObject({ ok: false, code: 'invalid_prompt_link_id' });
    expect(
      parsePromptLinkSubmissionFields({
        promptLinkId: 'abcdefghijklmnop',
        promptLinkEdited: 'yes',
      }),
    ).toMatchObject({ ok: false, code: 'invalid_prompt_link_edited' });
    expect(
      parsePromptLinkSubmissionFields({
        promptLinkId: 'abcdefghijklmnop',
        promptLinkEdited: true,
      }),
    ).toEqual({
      ok: true,
      promptLinkId: 'abcdefghijklmnop',
      promptLinkEdited: true,
    });
  });

  it('strips promptLinkId and promptLinkEdited from forwardedBody in classifyPromptRequest', () => {
    const { forwardedBody } = classifyPromptRequest(
      {
        prompt: [{ type: 'text', text: 'hello' }],
        promptLinkId: 'abcdefghijklmnop',
        promptLinkEdited: false,
      },
      { workspaceCwd: '/repo', primary: true, trusted: true },
    );
    expect(forwardedBody['promptLinkId']).toBeUndefined();
    expect(forwardedBody['promptLinkEdited']).toBeUndefined();
  });

  it('returns 400 prompt_link_capacity_reached instead of 201 dead link when global cap is full across other owners', async () => {
    const { baseUrl, store } = await startTestServer();
    for (let ownerIdx = 0; ownerIdx < 5; ownerIdx += 1) {
      const actor = {
        kind: 'oauth' as const,
        providerId: 'github',
        subject: `cap-owner-${ownerIdx}`,
        displayName: `cap-owner-${ownerIdx}`,
      };
      for (let i = 0; i < 100; i += 1) {
        await store.create({ text: `seed ${ownerIdx}-${i}` }, actor);
      }
    }

    const overflowRes = await fetch(`${baseUrl}/prompt-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-oauth-user': 'newcomer',
      },
      body: JSON.stringify({ text: 'Should be rejected cleanly' }),
    });
    expect(overflowRes.status).toBe(400);
    expect(await overflowRes.json()).toMatchObject({
      code: 'prompt_link_capacity_reached',
    });

    const listRes = await fetch(`${baseUrl}/prompt-links`, {
      headers: { 'x-test-oauth-user': 'newcomer' },
    });
    expect(await listRes.json()).toMatchObject({ links: [] });
  });

  it('serves 500 on a corrupted store and preserves the file bytes', async () => {
    const { baseUrl, storagePath } = await startTestServer();
    const createdIds: string[] = [];
    for (const text of ['First link', 'Second link']) {
      const res = await fetch(`${baseUrl}/prompt-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-oauth-user': 'alice',
        },
        body: JSON.stringify({ text }),
      });
      expect(res.status).toBe(201);
      createdIds.push(((await res.json()) as { link: { id: string } }).link.id);
    }
    const validRaw = await fs.readFile(storagePath, 'utf8');
    const corruptedRaw = `${validRaw}X`;
    await fs.writeFile(storagePath, corruptedRaw, 'utf8');

    const createRes = await fetch(`${baseUrl}/prompt-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-oauth-user': 'alice',
      },
      body: JSON.stringify({ text: 'Overwrite attempt' }),
    });
    expect(createRes.status).toBe(500);
    const listRes = await fetch(`${baseUrl}/prompt-links`, {
      headers: { 'x-test-oauth-user': 'alice' },
    });
    expect(listRes.status).toBe(500);
    expect(await fs.readFile(storagePath, 'utf8')).toBe(corruptedRaw);

    await fs.writeFile(storagePath, validRaw, 'utf8');
    const recovered = await fetch(`${baseUrl}/prompt-links`, {
      headers: { 'x-test-oauth-user': 'alice' },
    });
    expect(recovered.status).toBe(200);
    const body = (await recovered.json()) as {
      links: Array<{ id: string }>;
    };
    expect(new Set(body.links.map((item) => item.id))).toEqual(
      new Set(createdIds),
    );
  });
});
