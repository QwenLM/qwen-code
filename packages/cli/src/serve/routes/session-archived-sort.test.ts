/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { StandaloneSessionService } from '../conversations/standalone-session-service.js';
import { sendBridgeError } from '../server/error-response.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { registerSessionCatalogRoutes } from './session-catalog.js';
import { registerStandaloneSessionRoutes } from './standalone-sessions.js';

describe('archivedAt and alphabetical sort route validation', () => {
  it('validates sortBy=archivedAt and sortBy=alphabetical on GET /standalone/sessions', async () => {
    const list = vi.fn(async () => ({ sessions: [] }));
    const listConditional = vi.fn(async () => ({
      etag: 'W/"standalone-archived"',
      result: { sessions: [] },
    }));
    const app = express();
    app.use(express.json());
    registerStandaloneSessionRoutes(app, {
      service: { list, listConditional } as unknown as StandaloneSessionService,
      mutate: (() =>
        ((_req, _res, next) =>
          next()) as RequestHandler) as () => RequestHandler,
      sendBridgeError,
      isWorkspaceTrusted: () => true,
    });

    await request(app)
      .get('/standalone/sessions?sortBy=archivedAt')
      .expect(400);
    await request(app)
      .get('/standalone/sessions?archiveState=active&sortBy=archivedAt')
      .expect(400);
    await request(app)
      .get('/standalone/sessions?sortBy=unknownKey')
      .expect(400);

    await request(app)
      .get('/standalone/sessions?archiveState=archived&sortBy=archivedAt')
      .expect(200);
    expect(listConditional).toHaveBeenCalledWith(
      expect.objectContaining({
        archiveState: 'archived',
        sortBy: 'archivedAt',
      }),
      undefined,
    );

    await request(app)
      .get('/standalone/sessions?archiveState=archived&sortBy=alphabetical')
      .expect(200);
    expect(listConditional).toHaveBeenLastCalledWith(
      expect.objectContaining({
        archiveState: 'archived',
        sortBy: 'alphabetical',
      }),
      undefined,
    );
  });

  it('rejects sortBy=archivedAt without archiveState=archived on POST /sessions/catalog', async () => {
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      {
        workspaceCwd: '/tmp/ws',
        workspaceId: 'ws-1',
        primary: true,
        trusted: true,
      } as unknown as Parameters<typeof createWorkspaceRegistry>[0][number],
    ]);
    registerSessionCatalogRoutes(app, registry);

    const activeRes = await request(app)
      .post('/sessions/catalog')
      .send({
        workspaces: 'all',
        options: { archiveState: 'active', sortBy: 'archivedAt' },
      })
      .expect(400);
    expect(activeRes.body.code).toBe('invalid_session_catalog_request');

    const defaultRes = await request(app)
      .post('/sessions/catalog')
      .send({
        workspaces: 'all',
        options: { sortBy: 'archivedAt' },
      })
      .expect(400);
    expect(defaultRes.body.code).toBe('invalid_session_catalog_request');
  });
});
