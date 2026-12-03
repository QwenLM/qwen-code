/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonLinkGrant } from '../daemon-link-grants.js';
import type { SubSessionWorkspaceResolution } from '../create-sub-session.js';
import { registerDaemonLinkRoutes } from './daemon-link.js';

const WS_A = { workspaceId: 'id-a', workspaceCwd: '/srv/a' };
const WS_B = { workspaceId: 'id-b', workspaceCwd: '/srv/b' };

function grant(workspaces?: string[]): DaemonLinkGrant {
  return {
    id: 'grant-1',
    label: 'devbox',
    secretHash: '0'.repeat(64),
    ...(workspaces ? { workspaces } : {}),
    createdAt: '2026-12-03T00:00:00.000Z',
  };
}

function setup(
  options: {
    grant?: DaemonLinkGrant;
    refusals?: Record<
      string,
      Extract<SubSessionWorkspaceResolution, { kind: 'refused' }>['code']
    >;
    consensus?: boolean;
    draining?: boolean;
    rateLimited?: boolean;
  } = {},
) {
  const held = options.grant ?? grant();
  const authenticate = vi.fn(async (secret: string) =>
    secret === 'good-secret' ? held : undefined,
  );
  const resolve = (selector: string): SubSessionWorkspaceResolution => {
    const code = options.refusals?.[selector];
    if (code) return { kind: 'refused', code, reason: 'index text' };
    const target = [WS_A, WS_B].find(
      (ws) => ws.workspaceId === selector || ws.workspaceCwd === selector,
    );
    return target
      ? {
          kind: 'found',
          ...target,
          launcher: {} as never,
          workspaceGeneration: `gen-${target.workspaceId}`,
          assertCurrent: () => {},
        }
      : { kind: 'refused', code: 'workspace_not_found', reason: 'index text' };
  };
  const app = express();
  registerDaemonLinkRoutes(app, {
    authenticator: { authenticate },
    workspaces: { resolve, listTargets: () => [WS_A, WS_B] },
    workspaceRegistry: {
      getByWorkspaceId: () =>
        ({
          bridge: {
            permissionPolicy: options.consensus ? 'consensus' : 'default',
          },
        }) as never,
    },
    ...(options.rateLimited ? { rateLimiter: { checkRate: () => false } } : {}),
    isDaemonDraining: () => options.draining === true,
  });
  const post = (body: unknown, secret: string | null = 'good-secret') => {
    const req = request(app).post('/daemon-link/sub-sessions/resolve');
    if (secret !== null) req.set('Authorization', `Bearer ${secret}`);
    return req.send(body as object);
  };
  return { post, authenticate };
}

const resolveBody = (workspace: string) => ({ protocolVersion: 1, workspace });

describe('POST /daemon-link/sub-sessions/resolve', () => {
  it('returns the approved binding for a workspace the grant reaches', async () => {
    const { post } = setup();
    const res = await post(resolveBody('/srv/b'));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      protocolVersion: 1,
      workspaceId: 'id-b',
      workspaceCwd: '/srv/b',
      workspaceGeneration: 'gen-id-b',
    });
  });

  it('answers the same 401 for a missing or unknown secret', async () => {
    const { post } = setup();
    for (const secret of [null, 'wrong-secret']) {
      const res = await post(resolveBody('/srv/a'), secret);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        code: 'unauthorized',
        error: 'A valid daemon link grant is required.',
      });
    }
  });

  it('does not accept a token sent another way than a bearer header', async () => {
    const { post, authenticate } = setup();
    const res = await post(resolveBody('/srv/a'), null).set(
      'Authorization',
      'Basic good-secret',
    );
    expect(res.status).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('throttles failed attempts per source', async () => {
    const { post } = setup({ rateLimited: true });
    const res = await post(resolveBody('/srv/a'), 'wrong-secret');
    expect(res.status).toBe(429);
  });

  it.each([
    [{ workspace: '/srv/a' }],
    [{ protocolVersion: 1 }],
    [{ protocolVersion: 1, workspace: '  ' }],
    [{ protocolVersion: 1, workspace: '/srv/a', sessionId: null }],
    [[]],
  ])('refuses a malformed request %j', async (body) => {
    const { post } = setup();
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_resolve_request');
  });

  it('refuses a protocol version it does not speak', async () => {
    const { post } = setup();
    const res = await post({ protocolVersion: 2, workspace: '/srv/a' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'unsupported_protocol_version',
      supportedProtocolVersions: [1],
    });
  });

  it('refuses malformed JSON with its own code', async () => {
    const { post } = setup();
    const res = await post('{not json').set('Content-Type', 'application/json');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
  });

  it.each([
    ['workspace_not_found', 404],
    ['workspace_untrusted', 403],
    ['not_ready', 503],
    ['draining', 503],
  ] as const)(
    'answers %s with %i and lists what the grant can use',
    async (code, status) => {
      const { post } = setup({ refusals: { '/srv/x': code } });
      const res = await post(resolveBody('/srv/x'));
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      expect(res.body.error).not.toContain('index text');
      expect(res.body.workspaces).toEqual([WS_A, WS_B]);
    },
  );

  it('refuses while the daemon is shutting down', async () => {
    const { post } = setup({ draining: true });
    const res = await post(resolveBody('/srv/a'));
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('draining');
  });

  it('refuses a workspace that uses consensus approvals', async () => {
    const { post } = setup({ consensus: true });
    const res = await post(resolveBody('/srv/a'));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('consensus_unsupported');
  });

  describe('a grant limited to some workspaces', () => {
    it('reaches a listed workspace by path or id', async () => {
      const { post } = setup({ grant: grant(['/srv/a']) });
      expect((await post(resolveBody('id-a'))).status).toBe(200);
      expect((await post(resolveBody('/srv/a'))).status).toBe(200);
    });

    it('refuses any other workspace the same way, whether or not it exists', async () => {
      const { post } = setup({ grant: grant(['id-a']) });
      for (const selector of ['/srv/b', '/srv/nowhere']) {
        const res = await post(resolveBody(selector));
        expect(res.status).toBe(403);
        expect(res.body).toEqual({
          code: 'workspace_not_allowed',
          error: `This grant does not reach "${selector}".`,
          workspaces: [WS_A],
        });
      }
    });

    it('reports the state of a listed workspace that cannot run now', async () => {
      const { post } = setup({
        grant: grant(['/srv/c']),
        refusals: { '/srv/c': 'draining' },
      });
      const res = await post(resolveBody('/srv/c'));
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code: 'draining', workspaces: [] });
    });
  });
});
