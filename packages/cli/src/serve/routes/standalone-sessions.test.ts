/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import express, { type RequestHandler } from 'express';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_TRANSCRIPT_RESPONSE_MAX_BYTES } from './transcript-query-validation.js';
import {
  StandaloneSessionServiceError,
  type ListStandaloneSessionsOptions,
  type StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import { sendBridgeError } from '../server/error-response.js';
import { InvalidCursorError } from '../server/session-list.js';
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
    export: vi.fn(async () => ({
      format: 'md' as const,
      filename: 'session.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# Session',
    })),
    getTurnIndexPage: vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      snapshot: 'snap-1',
      totalTurns: 1,
      start: 0,
      turns: [],
    })),
    getTranscriptPage: vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      events: [],
      hasMore: false,
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:00.000Z',
    })),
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
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: 'next',
        size: 25,
        archiveState: 'archived',
        signal: expect.any(AbortSignal),
      }),
    );

    const invalid = await request(app).get('/standalone/sessions?cwd=/tmp');
    expect(invalid.status).toBe(400);
    expect(service.list).toHaveBeenCalledOnce();
  });

  it('returns invalid_cursor for an invalid standalone list cursor', async () => {
    const { app, service } = createHarness();
    // The standalone list passes `conversationKind: 'standalone-top-level'`,
    // so its cursor parser reports the metadata kind (see
    // listWorkspaceSessionsByMetadataForResponse).
    service.list.mockRejectedValueOnce(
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

  it('aborts a standalone catalog scan when the request disconnects', async () => {
    const { app, service } = createHarness();
    let listSignal: AbortSignal | undefined;
    service.list.mockImplementationOnce(
      async (options: ListStandaloneSessionsOptions = {}) => {
        listSignal = options.signal;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        return { sessions: [] };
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
    await vi.waitFor(() => expect(service.list).toHaveBeenCalledOnce());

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
    expect(service.export).toHaveBeenCalledWith(sessionId, 'md');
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

  it('serves standalone turn-index pages', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/turn-index?limit=10`,
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      v: 1,
      sessionId,
      snapshot: 'snap-1',
      totalTurns: 1,
      start: 0,
      turns: [],
    });
    expect(service.getTurnIndexPage).toHaveBeenCalledWith(sessionId, {
      limit: 10,
    });
  });

  it('continues a frozen turn index', async () => {
    const { app, service } = createHarness();
    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/turn-index?snapshot=snap-1&start=2&limit=10`,
    );
    expect(response.status).toBe(200);
    expect(service.getTurnIndexPage).toHaveBeenCalledWith(sessionId, {
      snapshot: 'snap-1',
      start: 2,
      limit: 10,
    });
  });

  it('accepts a backward anchor within a frozen snapshot', async () => {
    const { app, service } = createHarness();
    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?beforeRecordId=rec-1&snapshot=snap-1`,
    );
    expect(response.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenCalledWith(sessionId, {
      beforeRecordId: 'rec-1',
      snapshot: 'snap-1',
    });
  });

  it('rejects a standalone turn-index start without a snapshot', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/turn-index?start=2`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_transcript_cursor');
    expect(service.getTurnIndexPage).not.toHaveBeenCalled();
  });

  it('serves standalone transcript pages', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?atRecordId=rec-1&snapshot=snap-1&limit=50`,
    );

    expect(response.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenCalledWith(sessionId, {
      atRecordId: 'rec-1',
      snapshot: 'snap-1',
      limit: 50,
    });
  });

  it('rejects a standalone transcript anchor without a snapshot', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?atRecordId=rec-1`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_transcript_cursor');
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('forwards standalone transcript direction to the service', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?direction=backward`,
    );

    expect(response.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenCalledWith(sessionId, {
      direction: 'backward',
    });
  });

  it('rejects an unsupported standalone transcript direction', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?direction=forward`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_transcript_cursor');
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('rejects direction combined with another transcript anchor', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?direction=backward&cursor=cur-1`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_transcript_cursor');
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('rejects a bare transcript snapshot without an anchor', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?snapshot=snap-1`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_transcript_cursor');
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('forwards a cursor-only transcript read to the service', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?cursor=cur-1`,
    );

    expect(response.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenCalledWith(sessionId, {
      cursor: 'cur-1',
    });
  });

  it('forwards a beforeRecordId-only transcript read to the service', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?beforeRecordId=rec-1`,
    );

    expect(response.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenCalledWith(sessionId, {
      beforeRecordId: 'rec-1',
    });
  });

  it('returns the full transcript page envelope and disables caching', async () => {
    const { app, service } = createHarness();
    const page = {
      v: 1 as const,
      sessionId,
      events: [
        {
          v: 1 as const,
          type: 'session_update' as const,
          data: { update: { kind: 'x' } },
        },
      ],
      hasMore: true,
      nextCursor: 'next-cursor',
      targetRecordId: 'rec-9',
      hasOlder: true,
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-02T00:00:00.000Z',
    };
    service.getTranscriptPage.mockResolvedValueOnce(page as never);

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?atRecordId=rec-9&snapshot=snap-1`,
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual(page);
  });

  it('round-trips a transcript cursor into the next request', async () => {
    const { app, service } = createHarness();
    service.getTranscriptPage.mockResolvedValueOnce({
      v: 1 as const,
      sessionId,
      events: [],
      hasMore: true,
      nextCursor: 'next-cursor',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-02T00:00:00.000Z',
    } as never);

    const first = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?atRecordId=rec-1&snapshot=snap-1`,
    );
    expect(first.status).toBe(200);
    const nextCursor = first.body.nextCursor as string;

    const second = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?cursor=${nextCursor}`,
    );
    expect(second.status).toBe(200);
    expect(service.getTranscriptPage).toHaveBeenNthCalledWith(2, sessionId, {
      cursor: 'next-cursor',
    });
  });

  it('returns a partial transcript without a continuation cursor', async () => {
    const { app, service } = createHarness();
    const page = {
      v: 1 as const,
      sessionId,
      events: [],
      hasMore: false,
      partial: true as const,
      replayError: 'replay failed',
    };
    service.getTranscriptPage.mockResolvedValueOnce(page as never);
    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript`,
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual(page);
    expect(response.body.nextCursor).toBeUndefined();
    expect(response.body.hasMore).toBe(false);
  });

  it.each(['', '?compactedReplayMode=full'])(
    'preserves full replay frames with query %s',
    async (query) => {
      const { app, service } = createHarness();
      const events = [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            status: 'in_progress',
            _meta: { shellProgress: { chunks: ['x'] } },
          },
        },
      ];
      service.getTranscriptPage.mockResolvedValueOnce({
        v: 1,
        sessionId,
        events,
        hasMore: false,
      } as never);
      const response = await request(app).get(
        `/standalone/sessions/${sessionId}/transcript${query}`,
      );
      expect(response.status).toBe(200);
      expect(response.body.events).toEqual(events);
    },
  );

  it.each(['transcript', 'turn-index'] as const)(
    'rejects an oversized %s response',
    async (route) => {
      const { app, service } = createHarness();
      const oversized = 'x'.repeat(WORKSPACE_TRANSCRIPT_RESPONSE_MAX_BYTES + 1);
      if (route === 'transcript') {
        service.getTranscriptPage.mockResolvedValueOnce({
          v: 1,
          sessionId,
          events: [{ v: 1, type: 'session_update', data: { text: oversized } }],
          hasMore: false,
        } as never);
      } else {
        service.getTurnIndexPage.mockResolvedValueOnce({
          v: 1,
          sessionId,
          snapshot: 'snap-1',
          totalTurns: 1,
          start: 0,
          turns: [{ label: oversized }],
        } as never);
      }
      const response = await request(app).get(
        `/standalone/sessions/${sessionId}/${route}`,
      );
      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({
        code: 'transcript_page_too_large',
        sessionId,
        maxBytes: WORKSPACE_TRANSCRIPT_RESPONSE_MAX_BYTES,
      });
    },
  );

  it('rejects an invalid standalone transcript compactedReplayMode', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?compactedReplayMode=condensed`,
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_compacted_replay_mode');
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('projects compactedReplayMode=summary onto the response events', async () => {
    const { app, service } = createHarness();
    // An in-progress tool-call frame carrying shellProgress metadata is a
    // fixed point of neither the drop rule nor the strip rule: the summary
    // replay drops it, so the projected response carries no events. Asserting
    // the concrete projected shape (not `summarizeReplay(events)`) means a
    // revert of the route's summary branch to `page.events` flips this red.
    const events = [
      {
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            status: 'in_progress',
            _meta: { shellProgress: { chunks: ['x'] } },
          },
        },
      },
    ] as never;
    service.getTranscriptPage.mockResolvedValueOnce({
      v: 1 as const,
      sessionId,
      events,
      hasMore: false,
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:00.000Z',
    });

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?compactedReplayMode=summary`,
    );

    expect(response.status).toBe(200);
    expect(response.body.events).toEqual([]);
  });

  it('rejects unknown query keys on the transcript route', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/transcript?bogus=1`,
    );

    expect(response.status).toBe(400);
    expect(service.getTranscriptPage).not.toHaveBeenCalled();
  });

  it('rejects unknown query keys on the turn-index route', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/turn-index?bogus=1`,
    );

    expect(response.status).toBe(400);
    expect(service.getTurnIndexPage).not.toHaveBeenCalled();
  });
});
