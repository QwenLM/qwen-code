/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import type { DaemonLinkGrant } from '../daemon-link-grants.js';
import {
  SubSessionLaunchRefusal,
  type SubSessionLauncher,
  type SubSessionWorkspaceResolution,
} from '../create-sub-session.js';
import { SubSessionPrepareError } from '../sub-session-prepare.js';
import {
  MAX_LAUNCH_STREAMS_PER_GRANT,
  registerDaemonLinkRoutes,
} from './daemon-link.js';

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
    launch?: SubSessionLauncher['launchForRemoteCaller'];
    keepaliveMs?: number;
  } = {},
) {
  const held = options.grant ?? grant();
  let revoked = false;
  const authenticate = vi.fn(async (secret: string) =>
    secret === 'good-secret' && !revoked ? held : undefined,
  );
  const launchForRemoteCaller = vi.fn(
    options.launch ??
      (async () => {
        throw new Error('not expected');
      }),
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
          launcher: { launchForRemoteCaller } as unknown as SubSessionLauncher,
          workspaceGeneration: `gen-${target.workspaceId}`,
          assertCurrent: () => {},
        }
      : { kind: 'refused', code: 'workspace_not_found', reason: 'index text' };
  };
  const app = express();
  registerDaemonLinkRoutes(app, {
    authenticator: {
      authenticate,
      currentGrant: () => (revoked ? undefined : held),
    },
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
    ...(options.keepaliveMs ? { keepaliveMs: options.keepaliveMs } : {}),
  });
  const post = (body: unknown, secret: string | null = 'good-secret') => {
    const req = request(app).post('/daemon-link/sub-sessions/resolve');
    if (secret !== null) req.set('Authorization', `Bearer ${secret}`);
    return req.send(body as object);
  };
  const launch = (body: unknown, secret = 'good-secret') =>
    request(app)
      .post('/daemon-link/sub-sessions')
      .set('Authorization', `Bearer ${secret}`)
      .send(body as object);
  return {
    app,
    post,
    launch,
    authenticate,
    launchForRemoteCaller,
    revoke: () => {
      revoked = true;
    },
  };
}

type LinkCaller = Parameters<SubSessionLauncher['launchForRemoteCaller']>[1];

const launchBody = (overrides: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  workspaceId: 'id-a',
  workspaceCwd: '/srv/a',
  workspaceGeneration: 'gen-id-a',
  prompt: 'Run the tests',
  completion: 'first-turn',
  approvalMode: 'default',
  callerSessionId: 'caller-1',
  callerWorkspaceCwd: '/home/me/repo',
  callerTitle: 'Fix CI',
  ...overrides,
});

/** The events of a finished stream, in order. */
const events = (body: string) =>
  body
    .split('\n\n')
    .filter((block) => block.startsWith('event: '))
    .map((block) => {
      const [event, data] = block.split('\n');
      return {
        event: event!.slice('event: '.length),
        data: JSON.parse(data!.slice('data: '.length)) as unknown,
      };
    });

const resolveBody = (workspace: string) => ({ protocolVersion: 1, workspace });

describe('POST /daemon-link/sub-sessions/resolve', () => {
  it('returns the approved binding for a workspace the grant reaches', async () => {
    const { post } = setup();
    const res = await post(resolveBody('/srv/b'));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      protocolVersion: 1,
      supportsSessionFollowUp: true,
      supportsCallerReasoningEffort: true,
      supportsRequestedReasoningEffort: true,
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

describe('POST /daemon-link/sub-sessions', () => {
  it.each([
    ['a missing field', { prompt: undefined }],
    ['a null session', { sessionId: null }],
    ['an invalid session', { sessionId: '../other' }],
    ['a follow-up with a model', { sessionId: randomUUID(), model: 'other' }],
    ['a follow-up with a name', { sessionId: randomUUID(), name: 'other' }],
    ['a claim to be a person', { sessionId: randomUUID(), byPerson: true }],
    ['an inherited key', { constructor: 'x' }],
    ['a caller id with a separator', { callerSessionId: 'a:b' }],
    ['an unknown approval mode', { approvalMode: 'anything' }],
    ['an unknown completion', { completion: 'later' }],
    ['an invalid caller effort', { callerReasoningEffort: 'bogus' }],
    ['an invalid requested effort', { reasoningEffort: 'bogus' }],
    [
      'a follow-up with a reasoning effort',
      { sessionId: randomUUID(), reasoningEffort: 'low' },
    ],
  ])('refuses %s before launching', async (_, overrides) => {
    const { launch, launchForRemoteCaller } = setup();
    const res = await launch(launchBody(overrides));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_launch_request');
    expect(launchForRemoteCaller).not.toHaveBeenCalled();
  });

  it.each([
    ['generation', { workspaceGeneration: 'gen-old' }],
    ['path', { workspaceCwd: '/srv/elsewhere' }],
  ])('refuses a binding whose %s no longer matches', async (_, overrides) => {
    const { launch, launchForRemoteCaller } = setup();
    const res = await launch(launchBody(overrides));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_changed');
    expect(launchForRemoteCaller).not.toHaveBeenCalled();
  });

  it('applies the grant scope before launching', async () => {
    const { launch, launchForRemoteCaller } = setup({
      grant: grant(['/srv/b']),
    });
    const res = await launch(launchBody());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('workspace_not_allowed');
    expect(launchForRemoteCaller).not.toHaveBeenCalled();
  });

  it('forwards the destination separately from the grant-scoped parent', async () => {
    const sessionId = randomUUID();
    const taskId = `${sessionId}:${randomUUID()}`;
    let remoteCaller: LinkCaller | undefined;
    const { launch, launchForRemoteCaller } = setup({
      launch: async (_info, caller) => {
        remoteCaller = caller;
        caller.report!.started({
          id: taskId,
          sessionId,
          workspaceCwd: '/srv/a',
          label: 'follow-up',
          byPerson: false,
        });
        caller.report!.settled('completed');
        return { sessionId, result: 'done' };
      },
    });
    const res = await launch(
      launchBody({ sessionId, callerReasoningEffort: 'high' }),
    );
    expect(launchForRemoteCaller).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        callerSessionId: 'daemon-link:grant-1:caller-1',
      }),
      expect.anything(),
    );
    await expect(remoteCaller?.resolveParentReasoningEffort?.()).resolves.toBe(
      'high',
    );
    expect(events(res.text)[0]).toEqual({
      event: 'accepted',
      data: expect.objectContaining({ sessionId, taskId }),
    });
  });

  it('forwards an explicit reasoningEffort onto the target launch', async () => {
    const { launch, launchForRemoteCaller } = setup({
      launch: async (_info, caller) => {
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'Run',
          byPerson: false,
        });
        caller.report!.settled('completed');
        return { sessionId: 'child-1' };
      },
    });
    const res = await launch(
      launchBody({ model: 'model-x', reasoningEffort: 'low' }),
    );
    expect(res.status).toBe(200);
    expect(launchForRemoteCaller).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'model-x',
        reasoningEffort: 'low',
      }),
      expect.anything(),
    );
    expect((await launch(launchBody({ reasoningEffort: 'high' }))).status).toBe(
      200,
    );
    const effortOnly = launchForRemoteCaller.mock.lastCall?.[0];
    expect(effortOnly).toHaveProperty('reasoningEffort', 'high');
    expect(effortOnly).not.toHaveProperty('model');
  });

  it('streams a first-turn launch and settles only after its result', async () => {
    const { launch, launchForRemoteCaller } = setup({
      launch: async (_info, caller) => {
        caller.report!.dispatched!();
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'Run the tests',
          byPerson: false,
        });
        caller.report!.waiting(true);
        caller.report!.settled('completed');
        return { sessionId: 'child-1', result: 'done', stopReason: 'end_turn' };
      },
    });
    const res = await launch(launchBody());
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(events(res.text)).toEqual([
      {
        event: 'accepted',
        data: {
          sessionId: 'child-1',
          workspaceId: 'id-a',
          workspaceCwd: '/srv/a',
          workspaceGeneration: 'gen-id-a',
        },
      },
      { event: 'dispatched', data: {} },
      { event: 'waiting', data: { waitingForInput: true } },
      { event: 'first_turn', data: { result: 'done', stopReason: 'end_turn' } },
      { event: 'settled', data: { status: 'completed' } },
    ]);
    const [info, caller] = launchForRemoteCaller.mock.calls[0]!;
    expect(info).toEqual({
      prompt: 'Run the tests',
      completion: 'first-turn',
      callerSessionId: 'daemon-link:grant-1:caller-1',
    });
    expect(caller).toMatchObject({
      approvalMode: 'default',
      link: { capKey: 'daemon-link:grant-1' },
      source: {
        type: 'source',
        sessionId: 'caller-1',
        workspaceCwd: '/home/me/repo',
        title: 'devbox · Fix CI',
        origin: 'agent',
      },
    });
  });

  it('forwards lost contact from a first-turn observation timeout', async () => {
    const { launch, launchForRemoteCaller } = setup({
      launch: async (_info, caller: LinkCaller) => {
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'Still running',
          byPerson: false,
        });
        caller.report!.settled('failed', undefined, true);
        return {
          sessionId: 'child-1',
          result: 'partial',
          stopReason: 'timeout',
        };
      },
    });
    const res = await launch(launchBody());
    expect(res.status).toBe(200);
    expect(events(res.text)).toEqual([
      {
        event: 'accepted',
        data: expect.objectContaining({ sessionId: 'child-1' }),
      },
      {
        event: 'first_turn',
        data: { result: 'partial', stopReason: 'timeout' },
      },
      {
        event: 'settled',
        data: { status: 'failed', lostContact: true },
      },
    ]);
    expect(launchForRemoteCaller).toHaveBeenCalledTimes(1);
  });

  it('streams a sent launch: the completion, then settled', async () => {
    const { launch } = setup({
      launch: async (_info, caller: LinkCaller) => {
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        setTimeout(() => {
          caller.report!.settled('completed');
          void caller
            .deliverCompletion({ displayText: 'all green' } as never)
            .then(() => caller.releaseCompletionSlot!());
        }, 5);
        return { sessionId: 'child-1' };
      },
    });
    const res = await launch(launchBody({ completion: 'sent' }));
    expect(events(res.text).map((e) => e.event)).toEqual([
      'accepted',
      'completion',
      'settled',
    ]);
  });

  it.each([
    ['too_many', 429],
    ['parent_not_persisted', 503],
    ['approval_mode_incompatible', 400],
    ['model_policy_rejected', 400],
  ] as const)(
    'answers a launcher refusal %s with %i before the stream opens',
    async (code, status) => {
      const { launch } = setup({
        launch: async () => {
          throw new SubSessionLaunchRefusal(code, 'refused');
        },
      });
      const res = await launch(launchBody());
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ code, error: 'refused' });
    },
  );

  it.each([
    ['prepare_timeout', 504],
    ['prepare_limit_exceeded', 429],
    ['prepare_aborted', 409],
  ] as const)(
    'answers SubSessionPrepareError %s with %i before the stream opens',
    async (code, status) => {
      const { launch } = setup({
        launch: async () => {
          throw new SubSessionPrepareError(code, 'prepare failed');
        },
      });
      const res = await launch(launchBody());
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ code, error: 'prepare failed' });
    },
  );

  it.each(['invalid_startup_config', 'startup_config_rejected'] as const)(
    'returns a definitive refusal for %s before acceptance',
    async (code) => {
      const { launch } = setup({
        launch: async () => {
          throw new SessionStartupConfigError(code, 'effort unavailable');
        },
      });
      const res = await launch(launchBody({ reasoningEffort: 'high' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code, error: 'effort unavailable' });
    },
  );

  it('does not map disk_space_critical for daemon-link launches', async () => {
    const { launch } = setup({
      launch: async () => {
        throw new SubSessionLaunchRefusal('disk_space_critical', 'refused');
      },
    });
    const res = await launch(launchBody());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'disk_space_critical', error: 'refused' });
  });

  it('reports a failure after acceptance as an error event', async () => {
    const { launch } = setup({
      launch: async (_info, caller) => {
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        throw new Error('subscription failed');
      },
    });
    const res = await launch(launchBody());
    expect(events(res.text).at(-1)).toEqual({
      event: 'error',
      data: {
        code: 'launch_failed',
        message: 'subscription failed',
        mayHaveStarted: true,
      },
    });
  });

  it('refuses dispatch if the grant is no longer current', async () => {
    const dispatch = vi.fn();
    const ctx = setup({
      launch: async (_info, caller) => {
        ctx.revoke();
        caller.assertCurrent();
        dispatch();
        return { sessionId: 'child-1' };
      },
    });
    const res = await ctx.launch(launchBody({ completion: 'sent' }));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('unauthorized');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['sent', 'first-turn'] as const)(
    'withholds an unauthorized %s result even before the keepalive',
    async (completion) => {
      const ctx = setup({
        launch: async (_info, caller) => {
          caller.report!.started({
            id: 'child-1',
            sessionId: 'child-1',
            workspaceCwd: '/srv/a',
            label: 'x',
            byPerson: false,
          });
          ctx.revoke();
          if (completion === 'sent') {
            await caller.deliverCompletion({ displayText: 'result' } as never);
            caller.releaseCompletionSlot!();
          }
          caller.report!.settled('completed');
          return { sessionId: 'child-1', result: 'result' };
        },
      });
      const res = await ctx.launch(launchBody({ completion }));
      const frames = events(res.text);
      expect(frames.map((frame) => frame.event)).toEqual(['accepted', 'error']);
      expect(frames.at(-1)?.data).toMatchObject({
        code: 'revoked',
        mayHaveStarted: true,
      });
    },
  );

  it('ends with revocation instead of settled if authorization changes after the result', async () => {
    const ctx = setup({
      launch: async (_info, caller) => {
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        await caller.deliverCompletion({ displayText: 'result' } as never);
        ctx.revoke();
        caller.report!.settled('completed');
        caller.releaseCompletionSlot!();
        return { sessionId: 'child-1' };
      },
    });
    const res = await ctx.launch(launchBody({ completion: 'sent' }));
    const frames = events(res.text);
    expect(frames.map((frame) => frame.event)).toEqual([
      'accepted',
      'completion',
      'error',
    ]);
    expect(frames.at(-1)?.data).toMatchObject({ code: 'revoked' });
  });

  it('ends an open stream when the grant is revoked, without stopping the turn', async () => {
    let held: LinkCaller | undefined;
    const ctx = setup({
      keepaliveMs: 10,
      launch: (_info, caller) => {
        held = caller;
        caller.report!.started({
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        return new Promise(() => {});
      },
    });
    const pending = ctx.launch(launchBody()).then((res) => res);
    await vi.waitFor(() => expect(held).toBeDefined());
    ctx.revoke();
    const res = await pending;
    expect(events(res.text).at(-1)).toMatchObject({
      event: 'error',
      data: { code: 'revoked' },
    });
    expect(() => held!.assertCurrent()).toThrow();
  });

  it('keeps following the turn after the caller closes the stream', async () => {
    let held: LinkCaller | undefined;
    const { app } = setup({
      launch: (_info, caller) => {
        held = caller;
        caller.report!.started({
          id: 'c',
          sessionId: 'c',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        return new Promise(() => {});
      },
    });
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(
          {
            port,
            method: 'POST',
            path: '/daemon-link/sub-sessions',
            headers: {
              Authorization: 'Bearer good-secret',
              'Content-Type': 'application/json',
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.end(JSON.stringify(launchBody({ completion: 'sent' })));
      });
      expect(res.statusCode).toBe(200);
      res.destroy();
      await vi.waitFor(() => expect(() => held!.assertCurrent()).toThrow());
      const caller = held!;
      expect(caller.report!.signal.aborted).toBe(false);
      caller.report!.waiting(true);
      caller.report!.settled('completed');
      await caller.deliverCompletion({ displayText: 'late' } as never);
      caller.releaseCompletionSlot!();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it(`holds at most ${MAX_LAUNCH_STREAMS_PER_GRANT} open streams per grant`, async () => {
    const { app } = setup({
      launch: (_info, caller) => {
        caller.report!.started({
          id: 'c',
          sessionId: 'c',
          workspaceCwd: '/srv/a',
          label: 'x',
          byPerson: false,
        });
        return new Promise(() => {});
      },
    });
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify(launchBody());
    const open = (): Promise<http.IncomingMessage> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            port,
            method: 'POST',
            path: '/daemon-link/sub-sessions',
            headers: {
              Authorization: 'Bearer good-secret',
              'Content-Type': 'application/json',
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.end(body);
      });
    const streams: http.IncomingMessage[] = [];
    try {
      for (let i = 0; i < MAX_LAUNCH_STREAMS_PER_GRANT; i++) {
        const res = await open();
        expect(res.statusCode).toBe(200);
        streams.push(res);
      }
      const refused = await open();
      expect(refused.statusCode).toBe(429);
      refused.resume();
      streams.pop()!.destroy();
      await vi.waitFor(async () => {
        const again = await open();
        streams.push(again);
        expect(again.statusCode).toBe(200);
      });
    } finally {
      for (const res of streams) res.destroy();
      server.closeAllConnections();
      server.close();
    }
  });
});
