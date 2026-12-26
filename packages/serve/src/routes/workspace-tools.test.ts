/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  registerWorkspaceQualifiedToolsRoutes,
  registerWorkspaceToolsRoutes,
} from './workspace-tools.js';

const passthrough: RequestHandler = (_req, _res, next) => {
  next();
};
const safeBody = (req: express.Request) =>
  req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};

describe('workspace tool toggle cache invalidation', () => {
  it('invalidates serve features once on legacy success and not on failure', async () => {
    const app = express();
    app.use(express.json());
    const invalidateServeFeaturesCache = vi.fn();
    const sendBridgeError = vi.fn((res: express.Response) => {
      res.status(500).json({ code: 'tool_write_failed' });
    });
    const setWorkspaceToolEnabled = vi
      .fn()
      .mockResolvedValueOnce({ toolName: 'Bash', enabled: false })
      .mockRejectedValueOnce(new Error('write failed'));
    registerWorkspaceToolsRoutes(app, {
      boundWorkspace: '/workspace',
      workspace: { setWorkspaceToolEnabled } as never,
      mutate: () => passthrough,
      safeBody,
      sendBridgeError,
      parseAndValidateClientId: () => undefined,
      invalidateServeFeaturesCache,
    });

    await request(app)
      .post('/workspace/tools/Bash/enable')
      .send({ enabled: false })
      .expect(200);
    expect(setWorkspaceToolEnabled).toHaveBeenCalledTimes(1);
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);

    await request(app)
      .post('/workspace/tools/Bash/enable')
      .send({ enabled: false })
      .expect(500);
    expect(setWorkspaceToolEnabled).toHaveBeenCalledTimes(2);
    expect(sendBridgeError).toHaveBeenCalledTimes(1);
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);
  });

  it('invalidates serve features once on qualified success and not on failure', async () => {
    const app = express();
    app.use(express.json());
    const invalidateServeFeaturesCache = vi.fn();
    const sendBridgeError = vi.fn((res: express.Response) => {
      res.status(500).json({ code: 'tool_write_failed' });
    });
    const setWorkspaceToolEnabled = vi
      .fn()
      .mockResolvedValueOnce({ toolName: 'Bash', enabled: true })
      .mockRejectedValueOnce(new Error('write failed'));
    const workspaceRegistry = {
      getEntryByWorkspaceId: (workspace: string) =>
        workspace === 'primary'
          ? {
              state: 'active',
              workspaceCwd: '/workspace',
              workspaceId: 'primary',
              current: {
                runtime: {
                  trusted: true,
                  workspaceCwd: '/workspace',
                  bridge: { knownClientIds: () => new Set<string>() },
                  workspaceService: { setWorkspaceToolEnabled },
                },
              },
            }
          : undefined,
    } as unknown as WorkspaceRegistry;
    registerWorkspaceQualifiedToolsRoutes(app, {
      workspaceRegistry,
      mutate: () => passthrough,
      safeBody,
      sendBridgeError,
      invalidateServeFeaturesCache,
    });

    await request(app)
      .post('/workspaces/primary/tools/Bash/enable')
      .send({ enabled: true })
      .expect(200);
    expect(setWorkspaceToolEnabled).toHaveBeenCalledTimes(1);
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);

    await request(app)
      .post('/workspaces/primary/tools/Bash/enable')
      .send({ enabled: false })
      .expect(500);
    expect(setWorkspaceToolEnabled).toHaveBeenCalledTimes(2);
    expect(sendBridgeError).toHaveBeenCalledTimes(1);
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);
  });
});
