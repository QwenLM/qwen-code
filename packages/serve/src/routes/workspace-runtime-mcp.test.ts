/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { registerWorkspaceRuntimeMcpRoutes } from './workspace-runtime-mcp.js';

describe('workspace MCP endpoint-scoped OAuth support', () => {
  it.each([
    ['live', true, true],
    ['live', undefined, undefined],
    ['cache', true, undefined],
  ] as const)(
    'projects a %s owner capability of %s as %s',
    async (source, ownerSupport, publicSupport) => {
      const app = express();
      const server = {
        name: 'docs',
        status: 'ok',
        mcpStatus: 'connected',
        transportState: 'live',
        configuredEndpointStatus: {
          status: 'error',
          mcpStatus: 'disconnected',
        },
      };
      const runtime = {
        trusted: true,
        workspaceCwd: process.cwd(),
        workspaceService: {
          getWorkspaceMcpStatus: async () => ({
            v: 1,
            workspaceCwd: process.cwd(),
            initialized: true,
            source,
            servers: [server],
            configuredRestartSupportedByOwner: true,
            endpointScopedMcpAuthSupportedByOwner: ownerSupport,
          }),
        },
      };
      registerWorkspaceRuntimeMcpRoutes(app, {
        workspaceRegistry: {
          primaryEntry: { state: 'active', current: { runtime } },
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        safeBody: () => ({}),
        sendBridgeError: (_res, error) => {
          throw error;
        },
      });

      const response = await request(app).get('/workspace/runtime/mcp');
      expect(response.status).toBe(200);
      expect(response.body.servers).toEqual([server]);
      expect(response.body.supportsEndpointScopedMcpAuth).toBe(publicSupport);
      expect(response.body).not.toHaveProperty(
        'endpointScopedMcpAuthSupportedByOwner',
      );
      expect(response.body).not.toHaveProperty(
        'configuredRestartSupportedByOwner',
      );
    },
  );
});
