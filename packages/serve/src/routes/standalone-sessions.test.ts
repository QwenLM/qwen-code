/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import express, { type RequestHandler } from 'express';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StandaloneSessionServiceError,
  type ListStandaloneSessionsOptions,
  type StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import { sendBridgeError } from '../server/error-response.js';
import { InvalidCursorError } from '../server/session-list.js';
import { gzipJsonResponses } from '../gzip-response.js';
import { registerStandaloneSessionRoutes } from './standalone-sessions.js';

const sessionId = '11111111-1111-4111-8111-111111111111';

function createHarness({
  isWorkspaceTrusted = () => true,
}: {
  isWorkspaceTrusted?: () => boolean;
} = {}) {
  const service = {
    getOptions: vi.fn(async () => ({
      v: 1 as const,
      initialized: true,
      current: { authType: 'openai', modelId: 'qwen-test' },
      approvalMode: 'default' as const,
      providers: [],
    })),
    create: vi.fn(async () => ({
      session: {
        sessionId,
        clientId: 'client-1',
        workspaceCwd: '/conversations',
        attached: false,
        sourceType: 'standalone',
      },
      projectlessOutputDirectory: '/conversations/conversation-child',
      workingDirectory: { state: 'ready' as const },
    })),
    list: vi.fn(async (_options: ListStandaloneSessionsOptions = {}) => ({
      sessions: [],
    })),
    listConditional: vi.fn(async () => ({
      etag: 'W/"standalone-list"',
      result: { sessions: [] },
    })),
    get: vi.fn(async () => ({
      sessionId,
      workspaceCwd: '/conversations',
      sourceType: 'standalone',
      context: { kind: 'standalone' as const },
      clientCount: 0,
      hasActivePrompt: false,
      isArchived: false,
    })),
    load: vi.fn(async () => ({ sessionId, action: 'load' })),
    resume: vi.fn(async () => ({ sessionId, action: 'resume' })),
    repairDirectory: vi.fn(async () => ({
      sessionId,
      projectlessOutputDirectory: '/conversations/conversation-child',
      workingDirectory: { state: 'ready' as const },
    })),
    rename: vi.fn(async (_id, displayName: string) => ({
      sessionId,
      displayName,
    })),
    suggestTitle: vi.fn(
      async (id: string, _clientId?: string, _signal?: AbortSignal) => ({
        sessionId: id,
        title: 'Suggested standalone title',
      }),
    ),
    getTitleHistory: vi.fn(
      async (
        id: string,
        _options?: { archived?: boolean; signal?: AbortSignal },
      ) => ({
        sessionId: id,
        current: {
          displayName: 'Current standalone title',
          source: 'manual' as const,
          updatedAt: '2027-01-01T04:00:00.000Z',
        },
        history: [
          {
            displayName: 'Original standalone prompt',
            source: 'prompt' as const,
            updatedAt: '2026-12-31T12:00:00.000Z',
          },
        ],
      }),
    ),
    export: vi.fn(
      async (_sessionId: string, _format: string, _signal?: AbortSignal) => ({
        format: 'md' as const,
        filename: 'session.md',
        mimeType: 'text/markdown; charset=utf-8',
        content: '# Session',
      }),
    ),
    archive: vi.fn(async () => ({
      archived: [sessionId],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    unarchive: vi.fn(async () => ({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    })),
    delete: vi.fn(async () => ({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    })),
    cleanupDisconnectedCreate: vi.fn(async () => undefined),
    cleanupDisconnectedRestore: vi.fn(async () => undefined),
  };
  const mutate = vi.fn(() => ((_req, _res, next) => next()) as RequestHandler);
  const app = express();
  app.use(express.json());
  registerStandaloneSessionRoutes(app, {
    service: service as unknown as StandaloneSessionService,
    mutate,
    sendBridgeError,
    isWorkspaceTrusted,
  });
  return { app, service, mutate };
}

describe('standalone session routes', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('forwards startup selection and rejects malformed or conflicting selection before create', async () => {
    const { app, service } = createHarness();
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
    };
    await request(app)
      .post('/standalone/sessions')
      .send({ sessionId, startupConfig })
      .expect(200);
    expect(service.create).toHaveBeenCalledWith({ sessionId, startupConfig });
    service.create.mockClear();
    for (const body of [
      { sessionId, startupConfig: {} },
      { sessionId, startupConfig: { modelServiceId: 'x'.repeat(257) } },
      { sessionId, startupConfig, modelServiceId: 'legacy' },
      { sessionId, startupConfig: { ...startupConfig, extra: true } },
    ]) {
      const response = await request(app)
        .post('/standalone/sessions')
        .send(body)
        .expect(400);
      expect(response.body.code).toBe('invalid_startup_config');
    }
    expect(service.create).not.toHaveBeenCalled();
  });

  it('returns 422 for a definite startup selection rejection', async () => {
    const { app, service } = createHarness();
    service.create.mockRejectedValueOnce(
      new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
      ),
    );
    const response = await request(app)
      .post('/standalone/sessions')
      .send({
        sessionId,
        startupConfig: { modelServiceId: 'm', reasoningEffort: 'high' },
      })
      .expect(422);
    expect(response.body).toMatchObject({
      code: 'startup_config_rejected',
      error: 'unsupported effort',
    });
  });

  it('returns 503 system_overloaded with Retry-After 15 for a load refusal', async () => {
    const { app, service } = createHarness();
    service.create.mockRejectedValueOnce(
      new SystemOverloadedError('cpu_load', 2.5, 20),
    );
    const response = await request(app)
      .post('/standalone/sessions')
      .send({ sessionId })
      .expect(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
  });

  it('rejects invalid standalone compacted replay mode', async () => {
    const { app, service } = createHarness();
    const response = await request(app)
      .post(`/standalone/sessions/${sessionId}/load`)
      .send({ compactedReplayMode: 'invalid' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_request');
    expect(service.load).not.toHaveBeenCalled();
  });

  it('returns session options without accepting workspace inputs', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get('/standalone/session-options');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      initialized: true,
      current: { authType: 'openai', modelId: 'qwen-test' },
      approvalMode: 'default',
      providers: [],
    });
    expect(service.getOptions).toHaveBeenCalledOnce();

    const invalid = await request(app).get(
      '/standalone/session-options?cwd=/tmp',
    );
    expect(invalid.status).toBe(400);
    expect(service.getOptions).toHaveBeenCalledOnce();
  });

  it('creates a prompt-less standalone session without workspace inputs', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .post('/standalone/sessions')
      .send({ sessionId, approvalMode: 'default' });

    expect(response.status).toBe(200);
    expect(service.create).toHaveBeenCalledWith({
      sessionId,
      approvalMode: 'default',
    });
    expect(response.body).toMatchObject({
      sessionId,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      workingDirectory: { state: 'ready' },
    });
  });

  it('detaches only the response client when creation outlives the request', async () => {
    const { app, service } = createHarness();
    service.cleanupDisconnectedCreate.mockRejectedValueOnce(
      new Error('transient'),
    );
    let finishCreate!: () => void;
    service.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = () =>
            resolve({
              session: {
                sessionId,
                clientId: 'client-1',
                workspaceCwd: '/conversations',
                attached: false,
                sourceType: 'standalone',
              },
              projectlessOutputDirectory: '/conversations/conversation-child',
              workingDirectory: { state: 'ready' },
            });
        }),
    );
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ sessionId });
    const operation = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/standalone/sessions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    });
    operation.on('error', () => undefined);
    operation.end(body);
    await vi.waitFor(() => expect(service.create).toHaveBeenCalledOnce());

    operation.destroy();
    await vi.waitFor(async () => {
      const connections = await new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) =>
          error ? reject(error) : resolve(count),
        ),
      );
      expect(connections).toBe(0);
    });
    finishCreate();

    await vi.waitFor(() =>
      expect(service.cleanupDisconnectedCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            sessionId,
            clientId: 'client-1',
          }),
        }),
      ),
    );
    expect(service.cleanupDisconnectedCreate).toHaveBeenCalledTimes(2);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it.each([
    [{ sessionId, cwd: '/tmp' }, 'unknown fields'],
    [[], 'JSON object'],
    [{ sessionId, approvalMode: 'unknown' }, 'known approval mode'],
  ])(
    'rejects invalid create bodies before calling the service',
    async (body, message) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post('/standalone/sessions')
        .send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toContain(message);
      expect(service.create).not.toHaveBeenCalled();
    },
  );

  it('returns 202 while an exact session id is still creating', async () => {
    const { app, service } = createHarness();
    service.get.mockResolvedValueOnce({
      sessionId,
      state: 'creating',
    } as never);

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}`,
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ sessionId, state: 'creating' });
  });

  it('validates and forwards list query options', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      '/standalone/sessions?cursor=next&size=25&archiveState=archived',
    );

    expect(response.status).toBe(200);
    expect(service.listConditional).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: 'next',
        size: 25,
        archiveState: 'archived',
        signal: expect.any(AbortSignal),
      }),
      undefined,
    );

    const invalid = await request(app).get('/standalone/sessions?cwd=/tmp');
    expect(invalid.status).toBe(400);
    expect(service.listConditional).toHaveBeenCalledOnce();
  });

  it('returns invalid_cursor for an invalid standalone list cursor', async () => {
    const { app, service } = createHarness();
    // The standalone list passes `conversationKind: 'standalone-top-level'`,
    // so its cursor parser reports the metadata kind (see
    // listWorkspaceSessionsByMetadataForResponse).
    service.listConditional.mockRejectedValueOnce(
      new InvalidCursorError('invalid', 'metadata'),
    );

    const response = await request(app).get(
      '/standalone/sessions?cursor=invalid',
    );

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'Invalid cursor: "invalid" is not a valid metadata cursor',
      code: 'invalid_cursor',
    });
  });

  it('tells pollers to revalidate the standalone list rather than reuse it', async () => {
    const { app, service } = createHarness();

    const first = await request(app).get('/standalone/sessions');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-cache');

    // The header must not displace the conditional GET this route already
    // serves: a matching validator still answers an empty 304, and that
    // response carries the header too.
    const etag = first.headers['etag'] as string;
    expect(etag).toBe('W/"standalone-list"');
    const revalidated = await request(app)
      .get('/standalone/sessions')
      .set('If-None-Match', etag);
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');
    expect(revalidated.headers['cache-control']).toBe('private, no-cache');
    expect(revalidated.headers['etag']).toBe('W/"standalone-list"');
    expect(service.listConditional).toHaveBeenCalledTimes(2);

    service.listConditional.mockResolvedValueOnce({
      etag: 'W/"standalone-list"',
    } as never);
    service.list.mockClear();
    const fast = await request(app)
      .get('/standalone/sessions')
      .set('If-None-Match', 'W/"standalone-list"')
      .expect(304);
    expect(fast.text).toBe('');
    expect(fast.headers['cache-control']).toBe('private, no-cache');
    expect(fast.headers['etag']).toBe('W/"standalone-list"');
    expect(service.listConditional).toHaveBeenLastCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      'W/"standalone-list"',
    );
    expect(service.list).not.toHaveBeenCalled();
  });

  // The case above mounts a bare app, so it pins the identity path only.
  // Production mounts gzipJsonResponses ahead of the routes and its compress
  // branch ends the response itself; this pins the combination the directive
  // actually depends on.
  it('revalidates a compressed standalone list behind the gzip middleware', async () => {
    const { service, mutate } = createHarness();
    const sessions = Array.from({ length: 8 }, (_, i) => ({
      sessionId: `session-${i}-0123456789abcdef`,
      title: `Conversation ${i} with a reasonably long title`,
      workingDirectory: `/home/user/projects/example-${i}`,
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:05:00.000Z',
      model: 'qwen3-coder-plus',
      approvalMode: 'default',
      state: 'idle',
    }));
    service.listConditional.mockImplementation((async (
      _options: ListStandaloneSessionsOptions,
      ifNoneMatch?: string,
    ) => {
      if (ifNoneMatch === 'W/"standalone-list"') {
        return { etag: 'W/"standalone-list"' };
      }
      return {
        etag: 'W/"standalone-list"',
        result: { sessions },
      };
    }) as never);

    const app = express();
    app.use(express.json());
    app.use(gzipJsonResponses());
    registerStandaloneSessionRoutes(app, {
      service: service as unknown as StandaloneSessionService,
      mutate,
      sendBridgeError,
      isWorkspaceTrusted: () => true,
    });

    const first = await request(app)
      .get('/standalone/sessions')
      .set('Accept-Encoding', 'gzip');
    expect(first.status).toBe(200);
    expect(first.headers['content-encoding']).toBe('gzip');
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(first.headers['etag']).toBe('W/"standalone-list"');
    expect(first.headers['vary']).toContain('Accept-Encoding');

    const revalidated = await request(app)
      .get('/standalone/sessions')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', 'W/"standalone-list"');
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');
    expect(revalidated.headers['etag']).toBe('W/"standalone-list"');
    expect(revalidated.headers['vary']).toContain('Accept-Encoding');
    expect(service.listConditional).toHaveBeenLastCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      'W/"standalone-list"',
    );
  });

  it('answers 304 on the recomputed path when fetch sends Cache-Control: no-cache alongside a matching If-None-Match', async () => {
    const { service, mutate } = createHarness();
    const sessions = Array.from({ length: 8 }, (_, i) => ({
      sessionId: `session-${i}-0123456789abcdef`,
      title: `Conversation ${i} with a reasonably long title`,
      workingDirectory: `/home/user/projects/example-${i}`,
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:05:00.000Z',
      model: 'qwen3-coder-plus',
      approvalMode: 'default',
      state: 'idle',
    }));
    // Always return a recomputed result (cold-arm / unwatched path) rather than
    // the fast-path `result: undefined` shortcut.
    service.listConditional.mockResolvedValue({
      etag: 'W/"standalone-recomputed"',
      result: { sessions },
    } as never);

    const app = express();
    app.use(express.json());
    app.use(gzipJsonResponses());
    registerStandaloneSessionRoutes(app, {
      service: service as unknown as StandaloneSessionService,
      mutate,
      sendBridgeError,
      isWorkspaceTrusted: () => true,
    });

    // WHATWG fetch() (browsers and Node undici) appends Cache-Control: no-cache
    // whenever a caller supplies If-None-Match, which makes Express's req.fresh
    // return false even when the recomputed ETag matches.
    const revalidated = await request(app)
      .get('/standalone/sessions')
      .set('Accept-Encoding', 'gzip')
      .set('Cache-Control', 'no-cache')
      .set('If-None-Match', 'W/"standalone-recomputed"');
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');
    expect(revalidated.headers['cache-control']).toBe('private, no-cache');
    expect(revalidated.headers['etag']).toBe('W/"standalone-recomputed"');
    expect(revalidated.headers['vary']).toContain('Accept-Encoding');

    const stale = await request(app)
      .get('/standalone/sessions')
      .set('Accept-Encoding', 'gzip')
      .set('Cache-Control', 'no-cache')
      .set('If-None-Match', 'W/"standalone-stale"');
    expect(stale.status).toBe(200);
    expect(stale.headers['etag']).toBe('W/"standalone-recomputed"');
    expect(stale.body).toEqual({ sessions });
  });

  it('aborts a standalone catalog scan when the request disconnects', async () => {
    const { app, service } = createHarness();
    let listSignal: AbortSignal | undefined;
    service.listConditional.mockImplementationOnce(
      async (options: ListStandaloneSessionsOptions = {}) => {
        listSignal = options.signal;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        return { etag: 'W/"standalone-list"', result: { sessions: [] } };
      },
    );
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const operation = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/standalone/sessions',
      method: 'GET',
    });
    operation.on('error', () => undefined);
    operation.end();
    await vi.waitFor(() =>
      expect(service.listConditional).toHaveBeenCalledOnce(),
    );

    operation.destroy();

    await vi.waitFor(() => expect(listSignal?.aborted).toBe(true));
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it.each(['load', 'resume'] as const)(
    'accepts only restore options on %s',
    async (action) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          historyPageSize: 20,
          liveReplayMode: 'summary',
          compactedReplayMode: 'summary',
          hideInheritedHistory: true,
        });

      expect(response.status).toBe(200);
      expect(service[action]).toHaveBeenCalledWith(sessionId, {
        clientId: 'client-1',
        historyPageSize: 20,
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
        hideInheritedHistory: true,
      });

      const forbidden = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .send({ workspaceCwd: '/tmp' });
      expect(forbidden.status).toBe(400);
      expect(service[action]).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['load', false],
    ['resume', true],
  ] as const)(
    'cleans up a %s restore that finishes after the request disconnects',
    async (action, attached) => {
      const { app, service } = createHarness();
      service.cleanupDisconnectedRestore.mockRejectedValueOnce(
        new Error('transient'),
      );
      let finishRestore!: () => void;
      const restored = {
        sessionId,
        clientId: 'response-client',
        workspaceCwd: '/conversations',
        currentCwd: '/conversations/conversation-child',
        attached,
        sourceType: 'standalone' as const,
        context: { kind: 'standalone' as const },
        projectlessOutputDirectory: '/conversations/conversation-child',
        workingDirectory: { state: 'ready' as const },
        state: {},
      };
      service[action].mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRestore = () => resolve(restored as never);
          }),
      );
      const server = app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const operation = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `/standalone/sessions/${sessionId}/${action}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      operation.on('error', () => undefined);
      operation.end('{}');
      await vi.waitFor(() => expect(service[action]).toHaveBeenCalledOnce());

      operation.destroy();
      await vi.waitFor(async () => {
        const connections = await new Promise<number>((resolve, reject) =>
          server.getConnections((error, count) =>
            error ? reject(error) : resolve(count),
          ),
        );
        expect(connections).toBe(0);
      });
      finishRestore();

      await vi.waitFor(() =>
        expect(service.cleanupDisconnectedRestore).toHaveBeenCalledWith(
          restored,
        ),
      );
      expect(service.cleanupDisconnectedRestore).toHaveBeenCalledTimes(2);
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  );

  it('redacts full skill details from standalone restore replay arrays', async () => {
    const { app, service } = createHarness();
    service.load.mockResolvedValueOnce({
      sessionId,
      compactedReplay: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [],
              _meta: {
                availableSkills: ['bugfix'],
                availableSkillDetails: [
                  { name: 'bugfix', body: 'full skill body' },
                ],
              },
            },
          },
        },
      ],
    } as never);

    const response = await request(app)
      .post(`/standalone/sessions/${sessionId}/load`)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.compactedReplay[0].data.update._meta).toEqual({
      availableSkills: ['bugfix'],
    });
    expect(JSON.stringify(response.body)).not.toContain('full skill body');
  });

  it.each(['load', 'resume'] as const)(
    'redacts workflows from untrusted standalone %s replay arrays',
    async (action) => {
      const { app, service } = createHarness({
        isWorkspaceTrusted: () => false,
      });
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'help', description: 'Help' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
          },
        },
      };
      service[action].mockResolvedValueOnce({
        sessionId,
        compactedReplay: [commandsEvent],
        liveJournal: [commandsEvent],
        lifecycleReplay: [commandsEvent],
      } as never);

      const response = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .send({});

      expect(response.status).toBe(200);
      for (const replayKey of [
        'compactedReplay',
        'liveJournal',
        'lifecycleReplay',
      ] as const) {
        expect(
          response.body[replayKey][0].data.update.availableCommands.map(
            (command: { name: string }) => command.name,
          ),
        ).toEqual(['help']);
      }
    },
  );

  it('repairs an exact directory only with an empty object body', async () => {
    const { app, service } = createHarness();

    const response = await request(app).post(
      `/standalone/sessions/${sessionId}/repair-directory`,
    );

    expect(response.status).toBe(200);
    expect(service.repairDirectory).toHaveBeenCalledWith(sessionId);

    const invalid = await request(app)
      .post(`/standalone/sessions/${sessionId}/repair-directory`)
      .send({ prompt: 'do not replay' });
    expect(invalid.status).toBe(400);
    expect(service.repairDirectory).toHaveBeenCalledOnce();
  });

  it('rejects prototype keys instead of dropping them during body cleanup', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .post('/standalone/sessions')
      .set('Content-Type', 'application/json')
      .send(`{"sessionId":"${sessionId}","__proto__":{"cwd":"/tmp"}}`);

    expect(response.status).toBe(400);
    expect(response.body.error).toContain('unknown fields');
    expect(service.create).not.toHaveBeenCalled();
  });

  it('renames with the request client identity', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .patch(`/standalone/sessions/${sessionId}/metadata`)
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ displayName: 'Named session' });

    expect(response.status).toBe(200);
    expect(service.rename).toHaveBeenCalledWith(
      sessionId,
      'Named session',
      'client-1',
    );
  });

  it('returns standalone title history and rejects invalid query fields', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/title/history?archived=true`,
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      sessionId,
      current: {
        displayName: 'Current standalone title',
        source: 'manual',
        updatedAt: '2027-01-01T04:00:00.000Z',
      },
      history: [
        {
          displayName: 'Original standalone prompt',
          source: 'prompt',
          updatedAt: '2026-12-31T12:00:00.000Z',
        },
      ],
    });
    expect(service.getTitleHistory).toHaveBeenCalledWith(sessionId, {
      archived: true,
      signal: expect.any(AbortSignal),
    });

    expect(
      (
        await request(app).get(
          `/standalone/sessions/${sessionId}/title/history?view=full`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app).get(
          `/standalone/sessions/${sessionId}/title/history?archived=maybe`,
        )
      ).status,
    ).toBe(400);
    expect(service.getTitleHistory).toHaveBeenCalledTimes(1);
  });

  it('suggests a title with the request client identity and abort signal', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .post(`/standalone/sessions/${sessionId}/title/suggest`)
      .set('X-Qwen-Client-Id', 'client-1')
      .send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      sessionId,
      title: 'Suggested standalone title',
    });
    expect(service.suggestTitle).toHaveBeenCalledWith(
      sessionId,
      'client-1',
      expect.any(AbortSignal),
    );

    const unknownBody = await request(app)
      .post(`/standalone/sessions/${sessionId}/title/suggest`)
      .send({ unexpected: true });
    expect(unknownBody.status).toBe(400);
    expect(service.suggestTitle).toHaveBeenCalledTimes(1);
  });

  it('aborts the standalone title signal when the HTTP client disconnects mid-flight', async () => {
    const { app, service } = createHarness();
    let observedSignal: AbortSignal | undefined;
    let notifyEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    service.suggestTitle.mockImplementation(
      async (id: string, _clientId?: string, signal?: AbortSignal) => {
        observedSignal = signal;
        notifyEntered?.();
        return await new Promise((resolve) => {
          signal?.addEventListener(
            'abort',
            () => resolve({ sessionId: id, title: '' }),
            { once: true },
          );
        });
      },
    );
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const clientReq = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `/standalone/sessions/${sessionId}/title/suggest`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Qwen-Client-Id': 'client-1',
        },
      });
      clientReq.on('error', () => undefined);
      clientReq.end('{}');

      await entered;
      expect(observedSignal?.aborted).toBe(false);
      clientReq.destroy();

      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts when the client disconnects during an async mutation gate', async () => {
    const { service } = createHarness();
    let entered!: () => void;
    let advance!: () => void;
    let advanceMiddleware!: () => void;
    const middlewareEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const middlewareGate = new Promise<void>((resolve) => {
      advanceMiddleware = resolve;
    });
    const middlewareAdvanced = new Promise<void>((resolve) => {
      advance = resolve;
    });
    const app = express();
    app.use(express.json());
    registerStandaloneSessionRoutes(app, {
      service: service as unknown as StandaloneSessionService,
      mutate: () => async (_req, _res, next) => {
        entered();
        await middlewareGate;
        next();
        advance();
      },
      sendBridgeError,
      isWorkspaceTrusted: () => true,
    });
    const server = createServer(app);
    let socketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      socketClosed = resolve;
    });
    server.on('connection', (socket) => socket.once('close', socketClosed));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;

    try {
      const clientReq = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `/standalone/sessions/${sessionId}/title/suggest`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      clientReq.on('error', () => undefined);
      clientReq.end('{}');
      await middlewareEntered;
      clientReq.destroy();
      await serverSocketClosed;
      advanceMiddleware();
      await middlewareAdvanced;

      await vi.waitFor(() => {
        expect(service.suggestTitle).toHaveBeenCalledWith(
          sessionId,
          undefined,
          expect.objectContaining({ aborted: true }),
        );
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('streams an export with the existing renderer metadata', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/export?format=md`,
    );

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/markdown');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="session.md"',
    );
    expect(response.text).toBe('# Session');
    expect(service.export).toHaveBeenCalledWith(
      sessionId,
      'md',
      expect.any(AbortSignal),
    );
    const passedSignal = service.export.mock.calls[0]?.[2];
    expect(passedSignal).toBeInstanceOf(AbortSignal);
    expect(passedSignal?.aborted).toBe(false);
  });

  it('aborts the export AbortSignal when the HTTP client disconnects before headers are sent', async () => {
    const { app, service } = createHarness();
    let capturedSignal: AbortSignal | undefined;
    let exportStarted!: () => void;
    const exportStartedPromise = new Promise<void>((resolve) => {
      exportStarted = resolve;
    });
    let abortObserved!: () => void;
    const abortObservedPromise = new Promise<void>((resolve) => {
      abortObserved = resolve;
    });

    service.export.mockImplementationOnce(
      (_id: string, _format: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener(
            'abort',
            () => {
              abortObserved();
              const err = new Error('Session export aborted.');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
          exportStarted();
        }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      },
    );
    try {
      const { port } = server.address() as AddressInfo;
      const clientReq = httpRequest({
        host: '127.0.0.1',
        port,
        path: `/standalone/sessions/${sessionId}/export?format=md`,
        method: 'GET',
      });
      clientReq.on('error', () => {});
      clientReq.end();

      await exportStartedPromise;
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal!.aborted).toBe(false);

      clientReq.destroy();
      await abortObservedPromise;
      expect(capturedSignal!.aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(['archive', 'unarchive', 'delete'] as const)(
    'forwards validated %s batches',
    async (action) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post(`/standalone/sessions/${action}`)
        .send({ sessionIds: [sessionId, sessionId] });

      expect(response.status).toBe(200);
      expect(service[action]).toHaveBeenCalledWith([sessionId, sessionId]);

      const invalid = await request(app)
        .post(`/standalone/sessions/${action}`)
        .send({ sessionIds: [] });
      expect(invalid.status).toBe(400);
      expect(service[action]).toHaveBeenCalledOnce();
    },
  );

  it('uses the centralized standalone error serializer', async () => {
    const { app, service } = createHarness();
    service.get.mockRejectedValueOnce(
      new StandaloneSessionServiceError(
        'deletion_recovery_compromised',
        sessionId,
        'Deletion recovery is compromised.',
      ),
    );

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}`,
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: 'Deletion recovery is compromised.',
      code: 'deletion_recovery_compromised',
      errorKind: 'deletion_recovery_compromised',
      retryable: false,
      sessionId,
    });
  });
});
