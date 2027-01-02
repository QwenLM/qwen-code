/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  fakeDaemonLog,
  baseOpts,
  nonTrustedEmbedOpts,
  WS_BOUND,
  stopCreatedApps,
  makeWorkspaceRuntimeForTest,
  expectFixtureIntervalsReleased,
  restoreEnv,
  fakeStatusProvider,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as ripgrep from '@qwen-code/qwen-code-core/utils/ripgrepUtils.js';
import {
  McpServerNotFoundError,
  McpServerRestartFailedError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import type { ServeOptions } from './types.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import {
  loadSettings as loadModelSettings,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import * as generatedUi from './server/lazy-generated-ui.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import type {
  ServeSessionHooksStatus,
  ServeWorkspaceMcpStatus,
  ServeWorkspaceSkillsStatus,
  ServeWorkspaceToolsStatus,
} from '@qwen-code/acp-bridge/status';

describe('createServeApp', () => {
  describe('POST /workspace/mcp/initialize', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };

    it('accepts background discovery without a session client id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/mcp/initialize')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({});

      expect(res.status).toBe(202);
      expect(res.body).toEqual({ accepted: true });
      expect(bridge.workspaceMcpInitializeCalls).toBe(1);
    });
  });

  describe('POST /workspace/mcp/reload', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };

    it('accepts background reload without a session client id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/mcp/reload')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({});

      expect(res.status).toBe(202);
      expect(res.body).toEqual({ accepted: true });
      expect(bridge.workspaceMcpReloadCalls).toBe(1);
      expect(bridge.workspaceMcpReloadOptions).toEqual([
        {
          forceReconnectAll: undefined,
          forceReconnectWhich: undefined,
        },
      ]);
    });

    it('forwards reconnect options and rejects invalid values', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const enabled = await request(app)
        .post('/workspace/mcp/reload')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ forceReconnectAll: true });
      expect(enabled.status).toBe(202);
      expect(bridge.workspaceMcpReloadOptions).toEqual([
        {
          forceReconnectAll: true,
          forceReconnectWhich: undefined,
        },
      ]);

      const selected = await request(app)
        .post('/workspace/mcp/reload')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ forceReconnectWhich: ['docs'] });
      expect(selected.status).toBe(202);
      expect(bridge.workspaceMcpReloadOptions).toHaveLength(2);
      expect(bridge.workspaceMcpReloadOptions[1]).toEqual({
        forceReconnectAll: undefined,
        forceReconnectWhich: ['docs'],
      });

      const invalid = await request(app)
        .post('/workspace/mcp/reload')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ forceReconnectWhich: ['docs', 1] });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({
        code: 'invalid_force_reconnect_which',
      });
      expect(bridge.workspaceMcpReloadCalls).toBe(2);

      const conflicting = await request(app)
        .post('/workspace/mcp/reload')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({
          forceReconnectAll: true,
          forceReconnectWhich: ['docs'],
        });
      expect(conflicting.status).toBe(400);
      expect(conflicting.body).toMatchObject({
        code: 'conflicting_force_reconnect_options',
      });
      expect(bridge.workspaceMcpReloadCalls).toBe(2);
    });
  });

  describe('POST /workspace/mcp/:server/restart (#4175 Wave 4 PR 17)', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('401 on a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/mcp/docs/restart')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(401);
      expect(bridge.restartMcpServerCalls).toHaveLength(0);
    });

    it('restarts MCP on trusted loopback without a token', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/mcp/docs/restart')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        serverName: 'docs',
        restarted: true,
        durationMs: 42,
      });
      expect(bridge.restartMcpServerCalls).toHaveLength(1);
      expect(bridge.restartMcpServerCalls[0]?.serverName).toBe('docs');
    });

    it('forwards entryIndex=0 to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/docs/restart?entryIndex=0'),
      ).send({});
      expect(res.status).toBe(200);
      expect(bridge.restartMcpServerCalls[0]?.opts).toEqual({
        entryIndex: 0,
      });
    });

    it('treats entryIndex=* as all entries', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/docs/restart?entryIndex=*'),
      ).send({});
      expect(res.status).toBe(200);
      expect(bridge.restartMcpServerCalls[0]?.opts).toBeUndefined();
    });

    it('200 on soft skip with structured reason', async () => {
      const bridge = fakeBridge({
        restartMcpServerImpl: async (serverName) => ({
          serverName,
          restarted: false as const,
          skipped: true as const,
          reason: 'budget_would_exceed' as const,
        }),
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/docs/restart'),
      ).send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        serverName: 'docs',
        restarted: false,
        skipped: true,
        reason: 'budget_would_exceed',
      });
    });

    it('passes client identity into the bridge', async () => {
      // #4282 fold-in 1 (gpt-5.5 C2): see /workspace/init test above.
      // The workspace service receives the originator via the request
      // context; verify the request succeeds when the client-id is valid.
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/docs/restart'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({});
      expect(res.status).toBe(200);
      expect(bridge.restartMcpServerCalls).toHaveLength(1);
    });

    it('400 invalid_client_id on unknown X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/docs/restart'))
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({});
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        clientId: 'forged-client',
      });
      expect(bridge.restartMcpServerCalls).toHaveLength(0);
    });

    it('decodes URL-encoded server names', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      // Server name with hyphen + dot is a legitimate stdio MCP config key.
      const res = await auth(
        request(app).post(
          `/workspace/mcp/${encodeURIComponent('foo-bar.io')}/restart`,
        ),
      ).send({});
      expect(res.status).toBe(200);
      expect(bridge.restartMcpServerCalls[0]?.serverName).toBe('foo-bar.io');
    });

    it('404 when bridge reports SessionNotFoundError (no live channel)', async () => {
      const bridge = fakeBridge({
        restartMcpServerImpl: async () => {
          throw new SessionNotFoundError('mcp:docs');
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/docs/restart'),
      ).send({});
      expect(res.status).toBe(404);
    });

    it('400 when serverName exceeds 256 chars (#4282 fold-in 4 S1)', async () => {
      // Mirror the existing tool-name length cap so an unbounded path
      // parameter can't bloat SSE event bodies, ACP messages, or error
      // responses with arbitrarily long server names.
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const overlong = 'a'.repeat(257);
      const res = await auth(
        request(app).post(`/workspace/mcp/${overlong}/restart`),
      ).send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.restartMcpServerCalls).toHaveLength(0);
    });

    it('404 + code:mcp_server_not_found when bridge throws McpServerNotFoundError (#4297 fold-in 1, addresses #3260501148)', async () => {
      // Pin the `sendBridgeError` mapping under a route-layer test so
      // a future change to the `instanceof McpServerNotFoundError`
      // branch (e.g. cross-package bundling that breaks the prototype
      // chain) fails CI rather than silently degrading to 500.
      const bridge = fakeBridge({
        restartMcpServerImpl: async () => {
          throw new McpServerNotFoundError('ghost');
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/ghost/restart'),
      ).send({});
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        code: 'mcp_server_not_found',
        serverName: 'ghost',
      });
    });

    it('502 + code:mcp_server_restart_failed when bridge throws McpServerRestartFailedError (#4297 fold-in 1)', async () => {
      const bridge = fakeBridge({
        restartMcpServerImpl: async () => {
          throw new McpServerRestartFailedError('docs', 'DISCONNECTED');
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/mcp/docs/restart'),
      ).send({});
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        code: 'mcp_server_restart_failed',
        errorKind: 'protocol_error',
        serverName: 'docs',
        mcpStatus: 'DISCONNECTED',
      });
    });
  });

  describe('POST /workspace/mcp/servers (T2.8 #4514)', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('200 fresh add returns structured result', async () => {
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ name: 'echo', config: { command: 'echo', args: ['hello'] } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: 'echo',
        transport: 'stdio',
        replaced: false,
        shadowedSettings: false,
        toolCount: 3,
        originatorClientId: 'client-1',
      });
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(1);
      expect(bridge.addRuntimeMcpServerCalls[0]).toMatchObject({
        name: 'echo',
        config: { command: 'echo', args: ['hello'] },
        originatorClientId: 'client-1',
      });
    });

    it('400 fresh add requires X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers')).send({
        name: 'echo',
        config: { command: 'echo' },
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'missing_client_id',
      });
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('200 soft refuse (skipped:true, reason:budget_warning_only)', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        addRuntimeMcpServerImpl: async (name) => ({
          name,
          skipped: true as const,
          reason: 'budget_warning_only' as const,
        }),
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ name: 'echo', config: { command: 'echo' } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: 'echo',
        skipped: true,
        reason: 'budget_warning_only',
      });
    });

    it('400 invalid_server_name when name is empty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers')).send({
        name: '',
        config: { command: 'echo' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_server_name when name exceeds MAX_SERVER_NAME_LENGTH', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const overlong = 'a'.repeat(257);
      const res = await auth(request(app).post('/workspace/mcp/servers')).send({
        name: overlong,
        config: { command: 'echo' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_server_name when name contains illegal chars (slash)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers')).send({
        name: 'foo/bar',
        config: { command: 'echo' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_server_name when name is a reserved JS property', async () => {
      for (const name of ['__proto__', 'constructor', 'prototype']) {
        const bridge = fakeBridge();
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).post('/workspace/mcp/servers'),
        ).send({
          name,
          config: { command: 'echo' },
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_server_name');
        expect(res.body.error).toContain('reserved');
        expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
      }
    });

    it('400 missing_required_field when config is absent', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers')).send({
        name: 'echo',
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('missing_required_field');
      expect(res.body.field).toBe('config');
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('401 on a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/mcp/servers')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ name: 'echo', config: { command: 'echo' } });
      expect(res.status).toBe(401);
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_client_id on unknown X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({ name: 'echo', config: { command: 'echo' } });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        clientId: 'forged-client',
      });
      expect(bridge.addRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('409 mcp_budget_would_exceed when bridge throws with that errorKind', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        addRuntimeMcpServerImpl: async () => {
          throw Object.assign(new Error('Budget exceeded'), {
            data: { errorKind: 'mcp_budget_would_exceed', serverName: 'echo' },
          });
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ name: 'echo', config: { command: 'echo' } });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mcp_budget_would_exceed');
    });

    it('502 mcp_server_spawn_failed with body details', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        addRuntimeMcpServerImpl: async () => {
          throw Object.assign(new Error('Spawn failed'), {
            data: {
              errorKind: 'mcp_server_spawn_failed',
              serverName: 'broken',
              exitCode: 1,
              stderr: 'module not found',
              timeout: false,
            },
          });
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ name: 'broken', config: { command: 'bad-cmd' } });
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        code: 'mcp_server_spawn_failed',
        serverName: 'broken',
        exitCode: 1,
        stderr: 'module not found',
      });
    });

    it('503 acp_channel_unavailable when bridge throws with that errorKind', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        addRuntimeMcpServerImpl: async () => {
          throw Object.assign(new Error('No ACP channel'), {
            data: { errorKind: 'acp_channel_unavailable' },
          });
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/mcp/servers'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ name: 'echo', config: { command: 'echo' } });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('acp_channel_unavailable');
    });
  });

  describe('DELETE /workspace/mcp/servers/:name (T2.8 #4514)', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('200 removed:true with wasShadowingSettings:false', async () => {
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).delete('/workspace/mcp/servers/echo'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: 'echo',
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'client-1',
      });
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(1);
      expect(bridge.removeRuntimeMcpServerCalls[0]).toMatchObject({
        name: 'echo',
        originatorClientId: 'client-1',
      });
    });

    it('400 remove requires X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).delete('/workspace/mcp/servers/echo'),
      ).send();
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'missing_client_id',
      });
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('200 skipped:true when server not present (idempotent)', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        removeRuntimeMcpServerImpl: async (name) => ({
          name,
          skipped: true as const,
          reason: 'not_present' as const,
        }),
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).delete('/workspace/mcp/servers/ghost'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: 'ghost',
        skipped: true,
        reason: 'not_present',
      });
    });

    it('200 removed:true with wasShadowingSettings:true', async () => {
      const bridge = fakeBridge({
        knownClientIds: ['client-1'],
        removeRuntimeMcpServerImpl: async (name, originatorClientId) => ({
          name,
          removed: true as const,
          wasShadowingSettings: true,
          originatorClientId,
        }),
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).delete('/workspace/mcp/servers/shadowed-srv'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        name: 'shadowed-srv',
        removed: true,
        wasShadowingSettings: true,
        originatorClientId: 'client-1',
      });
    });

    it('400 invalid_server_name when path param has illegal chars', async () => {
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).delete('/workspace/mcp/servers/bad%2Fname'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_server_name when name exceeds MAX_SERVER_NAME_LENGTH', async () => {
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const overlong = 'a'.repeat(257);
      const res = await auth(
        request(app).delete(`/workspace/mcp/servers/${overlong}`),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send();
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_server_name');
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
    });

    it.each([
      ['__proto__', '%5F%5Fproto%5F%5F'],
      ['constructor', 'constructor'],
      ['prototype', 'prototype'],
    ] as const)(
      '400 invalid_server_name when name is a reserved JS property: %s',
      async (_name, pathSegment) => {
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).delete(`/workspace/mcp/servers/${pathSegment}`),
        )
          .set('X-Qwen-Client-Id', 'client-1')
          .send();
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_server_name');
        expect(res.body.error).toContain('reserved');
        expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
      },
    );

    it('401 on a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .delete('/workspace/mcp/servers/echo')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(401);
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
    });

    it('400 invalid_client_id on unknown X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).delete('/workspace/mcp/servers/echo'))
        .set('X-Qwen-Client-Id', 'forged-client')
        .send();
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        clientId: 'forged-client',
      });
      expect(bridge.removeRuntimeMcpServerCalls).toHaveLength(0);
    });
  });

  describe('POST /workspace/tools/:name/enable (#4175 Wave 4 PR 17)', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('401 on a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/tools/Bash/enable')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ enabled: false });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(bridge.setToolEnabledCalls).toHaveLength(0);
    });

    it.each(['/workspace', '/workspaces/primary'])(
      'notifies policy watchers only on successful tool changes via %s',
      async (prefix) => {
        const notifier = generatedUi.createGeneratedUiPolicyNotifier();
        const onChange = vi.fn();
        notifier.subscribe(onChange);
        vi.spyOn(
          generatedUi,
          'createGeneratedUiPolicyNotifier',
        ).mockReturnValueOnce(notifier);
        const bridge = fakeBridge();
        const workspaceRegistry = createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary',
            workspaceCwd: WS_BOUND,
            primary: true,
            bridge,
            workspaceService: {
              setWorkspaceToolEnabled: vi
                .fn()
                .mockResolvedValue({ toolName: 'Bash', enabled: false }),
            } as unknown as DaemonWorkspaceService,
          }),
        ]);
        const app = createServeApp(tokenOpts, undefined, {
          bridge,
          workspaceRegistry,
          persistDisabledTools: async () => {},
        });
        const post = (enabled: unknown) =>
          auth(request(app).post(`${prefix}/tools/Bash/enable`)).send({
            enabled,
          });
        await post('no').expect(400);
        expect(onChange).not.toHaveBeenCalled();
        await post(false).expect(200);
        expect(onChange).toHaveBeenCalledTimes(1);
      },
    );

    it('200 with the typed result on success (disable)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        persistDisabledTools: async () => {},
      });
      const res = await auth(
        request(app).post('/workspace/tools/Bash/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ toolName: 'Bash', enabled: false });
    });

    it('200 on enable=true (re-enable a previously disabled tool)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        persistDisabledTools: async () => {},
      });
      const res = await auth(
        request(app).post('/workspace/tools/Bash/enable'),
      ).send({ enabled: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ toolName: 'Bash', enabled: true });
    });

    it('rejects tool setting writes for an untrusted primary workspace', async () => {
      const persistDisabledTools = vi.fn(async () => undefined);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        persistDisabledTools,
        primaryWorkspaceTrusted: false,
      });

      const res = await auth(
        request(app).post('/workspace/tools/Bash/enable'),
      ).send({ enabled: false });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(persistDisabledTools).not.toHaveBeenCalled();
    });

    it('blocks trusted-only primary routes after trust is revoked', async () => {
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        primaryWorkspaceTrusted: false,
      });
      const requests = [
        auth(request(app).get('/workspace/git')),
        auth(request(app).post('/workspace/memory')).send({
          scope: 'workspace',
          content: 'memory',
        }),
        auth(request(app).post('/workspace/memory/remember')).send({
          content: 'remember this',
        }),
        auth(request(app).post('/workspace/agents')).send({
          scope: 'workspace',
          name: 'reviewer',
        }),
        auth(request(app).post('/workspace/mcp/initialize')).send({}),
        auth(request(app).post('/workspace/init')).send({}),
      ];

      const responses = await Promise.all(requests);
      for (const res of responses) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('untrusted_workspace');
      }
    });

    it('loads fallback workspace settings fail-closed during trust hot reload', async () => {
      const settingsRuntime = await import(
        '@qwen-code/settings/config/settings.js'
      );
      const loadSettings = vi.spyOn(settingsRuntime, 'loadSettings');
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        workspaceTrustHotReloadAvailable: true,
        getSessionBridges: () => [bridge],
      });

      const res = await auth(request(app).get('/workspace/trust'));

      expect(res.status).toBe(200);
      expect(loadSettings).toHaveBeenCalledWith(
        (app.locals as { boundWorkspace: string }).boundWorkspace,
        expect.objectContaining({
          skipWorkspaceSettings: true,
          workspaceTrusted: false,
        }),
      );
    });

    it('passes client identity into the bridge', async () => {
      // #4282 fold-in 1 (gpt-5.5 C2): see /workspace/init test above.
      // The workspace service receives the originator via the request
      // context; verify the request succeeds when the client-id is valid.
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        persistDisabledTools: async () => {},
      });
      const res = await auth(request(app).post('/workspace/tools/Bash/enable'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ toolName: 'Bash', enabled: false });
    });

    it('400 invalid_client_id on unknown X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/tools/Bash/enable'))
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({ enabled: false });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        clientId: 'forged-client',
      });
      expect(bridge.setToolEnabledCalls).toHaveLength(0);
    });

    it('400 when enabled is missing or non-boolean', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const missing = await auth(
        request(app).post('/workspace/tools/Bash/enable'),
      ).send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('invalid_enabled_flag');
      const bad = await auth(
        request(app).post('/workspace/tools/Bash/enable'),
      ).send({ enabled: 'truthy' });
      expect(bad.status).toBe(400);
      expect(bridge.setToolEnabledCalls).toHaveLength(0);
    });

    it('accepts URL-encoded MCP-qualified tool names', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        persistDisabledTools: async () => {},
      });
      // The SDK helper `encodeURIComponent`s the tool name; the route
      // path must round-trip the underscored MCP-qualified form
      // (`mcp__github__create_issue`) without mangling it.
      const res = await auth(
        request(app).post('/workspace/tools/mcp__github__create_issue/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body.toolName).toBe('mcp__github__create_issue');
    });

    it('trims surrounding whitespace before persisting (#4282 fold-in 4 C3)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        persistDisabledTools: async () => {},
      });
      const res = await auth(
        request(app).post('/workspace/tools/%20Bash%20/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body.toolName).toBe('Bash');
    });

    it('400 when whitespace-only path parameter trims to empty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      // `%20%20` is two spaces — survives the path-segment guard but
      // collapses to '' after trim. Surface the same 400 the
      // routing layer would return for an empty segment.
      const res = await auth(
        request(app).post('/workspace/tools/%20%20/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_tool_name');
      expect(bridge.setToolEnabledCalls).toHaveLength(0);
    });
  });

  describe('POST /workspace/skills/:name/enable', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
    const reviewSkill = {
      kind: 'skill' as const,
      status: 'ok' as const,
      name: 'review',
      description: 'Review changed code',
      level: 'bundled' as const,
      modelInvocable: true,
    };

    it('fails closed for a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/skills/review/enable')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ enabled: false });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
    });

    it('fails closed for Skill batches in a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const persistDisabledSkillsBatch = vi.fn();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge,
        persistDisabledSkillsBatch,
      });
      const res = await request(app)
        .post('/workspace/skills/enable')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ skillNames: ['review'], enabled: false });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(persistDisabledSkillsBatch).not.toHaveBeenCalled();
    });

    it('validates skill names and the enabled body', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const empty = await auth(
        request(app).post('/workspace/skills/%20%20/enable'),
      ).send({ enabled: false });
      expect(empty.status).toBe(400);
      expect(empty.body.code).toBe('invalid_skill_name');

      const tooLong = await auth(
        request(app).post(`/workspace/skills/${'a'.repeat(257)}/enable`),
      ).send({ enabled: false });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.code).toBe('invalid_skill_name');

      const badBody = await auth(
        request(app).post('/workspace/skills/review/enable'),
      ).send({ enabled: 'no' });
      expect(badBody.status).toBe(400);
      expect(badBody.body.code).toBe('invalid_enabled_flag');
    });

    it('persists a Skill toggle on trusted loopback without a token', async () => {
      const bridge = fakeBridge({
        workspaceSkillsImpl: async () => ({
          v: 1,
          workspaceCwd: WS_BOUND,
          initialized: true,
          skills: [reviewSkill],
        }),
      });
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: true,
        disabled: ['review'],
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        persistDisabledSkills,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/workspace/skills/%20ReViEw%20/enable')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ enabled: false });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        skillName: 'ReViEw',
        enabled: false,
        changed: true,
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
      expect(persistDisabledSkills).toHaveBeenCalledWith(
        WS_BOUND,
        'ReViEw',
        false,
        undefined,
      );
    });

    it('persists an unknown Skill name without catalog validation', async () => {
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: true,
        disabled: ['missing'],
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge({
          workspaceSkillsImpl: async () => ({
            v: 1,
            workspaceCwd: WS_BOUND,
            initialized: true,
            skills: [reviewSkill],
          }),
        }),
        boundWorkspace: WS_BOUND,
        persistDisabledSkills,
        primaryWorkspaceTrusted: true,
      });
      const res = await auth(
        request(app).post('/workspace/skills/missing/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        skillName: 'missing',
        enabled: false,
        changed: true,
      });
      expect(persistDisabledSkills).toHaveBeenCalledWith(
        WS_BOUND,
        'missing',
        false,
        undefined,
      );
    });

    it('rejects an unknown workspace client id before persistence', async () => {
      const persistDisabledSkills = vi.fn();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        persistDisabledSkills,
        primaryWorkspaceTrusted: true,
      });
      const res = await auth(
        request(app).post('/workspace/skills/review/enable'),
      )
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({ enabled: false });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(persistDisabledSkills).not.toHaveBeenCalled();
    });

    it('persists a non-user-invocable Skill name without catalog validation', async () => {
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: true,
        disabled: ['review'],
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge({
          workspaceSkillsImpl: async () => ({
            v: 1,
            workspaceCwd: WS_BOUND,
            initialized: true,
            skills: [{ ...reviewSkill, userInvocable: false }],
          }),
        }),
        boundWorkspace: WS_BOUND,
        persistDisabledSkills,
        primaryWorkspaceTrusted: true,
      });
      const res = await auth(
        request(app).post('/workspace/skills/review/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        skillName: 'review',
        enabled: false,
        changed: true,
      });
      expect(persistDisabledSkills).toHaveBeenCalledWith(
        WS_BOUND,
        'review',
        false,
        undefined,
      );
    });

    it('persists an inactive Extension Skill name without catalog validation', async () => {
      const persistDisabledSkills = vi.fn().mockResolvedValue({
        changed: false,
        disabled: [],
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge({
          workspaceSkillsImpl: async () => ({
            v: 1,
            workspaceCwd: WS_BOUND,
            initialized: true,
            skills: [
              { ...reviewSkill, level: 'extension', status: 'disabled' },
            ],
          }),
        }),
        boundWorkspace: WS_BOUND,
        persistDisabledSkills,
        primaryWorkspaceTrusted: true,
      });
      const res = await auth(
        request(app).post('/workspace/skills/review/enable'),
      ).send({ enabled: true });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        skillName: 'review',
        enabled: true,
        changed: false,
      });
      expect(persistDisabledSkills).toHaveBeenCalledWith(
        WS_BOUND,
        'review',
        true,
        undefined,
      );
    });

    it('rejects writes to an untrusted primary workspace', async () => {
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
      });
      const res = await auth(
        request(app).post('/workspace/skills/review/enable'),
      ).send({ enabled: false });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    });

    it('rejects Skill batch writes to an untrusted primary workspace', async () => {
      const persistDisabledSkillsBatch = vi.fn();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        persistDisabledSkillsBatch,
      });
      const res = await auth(
        request(app).post('/workspace/skills/enable'),
      ).send({ skillNames: ['review'], enabled: false });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(persistDisabledSkillsBatch).not.toHaveBeenCalled();
    });

    it('rejects an unknown workspace client id before Skill batch persistence', async () => {
      const persistDisabledSkillsBatch = vi.fn();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge({
          workspaceSkillsImpl: async () => ({
            v: 1,
            workspaceCwd: WS_BOUND,
            initialized: true,
            skills: [reviewSkill],
          }),
        }),
        boundWorkspace: WS_BOUND,
        persistDisabledSkillsBatch,
        primaryWorkspaceTrusted: true,
      });
      const res = await auth(request(app).post('/workspace/skills/enable'))
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({ skillNames: ['review'], enabled: false });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(persistDisabledSkillsBatch).not.toHaveBeenCalled();
    });
  });
});

describe('GET /workspace/mcp/:server/tools', () => {
  it('returns tools for a valid server name', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my-server/tools')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ serverName: 'my-server' });
    expect(bridge.workspaceMcpToolsCalls).toEqual(['my-server']);
  });

  it('decodes URL-encoded server names', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my%20server/tools')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(bridge.workspaceMcpToolsCalls).toEqual(['my server']);
  });

  it('400 when server name exceeds length limit', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const longName = 'a'.repeat(300);
    const res = await request(app)
      .get(`/workspace/mcp/${longName}/tools`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_server_name');
    expect(bridge.workspaceMcpToolsCalls).toHaveLength(0);
  });
});

describe('GET /workspace/mcp/:server/resources', () => {
  it('returns resources for a valid server name', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my-server/resources')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ serverName: 'my-server', resources: [] });
    expect(bridge.workspaceMcpResourcesCalls).toEqual(['my-server']);
  });

  it('decodes URL-encoded server names', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .get('/workspace/mcp/my%20server/resources')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(bridge.workspaceMcpResourcesCalls).toEqual(['my server']);
  });

  it('400 when server name exceeds length limit', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const longName = 'a'.repeat(300);
    const res = await request(app)
      .get(`/workspace/mcp/${longName}/resources`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_server_name');
    expect(bridge.workspaceMcpResourcesCalls).toHaveLength(0);
  });
});

describe('POST /workspace/mcp/:server/restart — entryIndex validation', () => {
  const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
  const auth = (req: request.Test): request.Test =>
    req
      .set('Host', `127.0.0.1:${tokenOpts.port}`)
      .set('Authorization', 'Bearer secret');

  it('400 on entryIndex=-1', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=-1'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
    expect(bridge.restartMcpServerCalls).toHaveLength(0);
  });

  it('400 on entryIndex=abc', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=abc'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
  });

  it('400 on entryIndex=1.5', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(tokenOpts, undefined, { bridge });
    const res = await auth(
      request(app).post('/workspace/mcp/docs/restart?entryIndex=1.5'),
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_entry_index');
  });
});

it.each(['patch', 'delete', 'delete-workspace'] as const)(
  '%s /workspace/models reloads siblings after a user write beside a workspace bucket',
  async (method) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-r3-scope-'));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const sibling = path.join(root, 'sibling');
    await fsp.mkdir(home);
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.mkdir(sibling);
    const userPath = path.join(home, 'settings.json');
    const workspacePath = path.join(workspace, '.qwen/settings.json');
    for (const [k, v] of Object.entries({
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'defaults.json'),
      QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(home, 'trusted.json'),
    }))
      vi.stubEnv(k, v);
    await fsp.writeFile(
      userPath,
      JSON.stringify({
        $version: 4,
        ...(method === 'delete-workspace'
          ? { voiceModel: 'workspace-model' }
          : {}),
        modelProviders: {
          openai: [
            { id: 'user-model', generationConfig: { contextWindowSize: 8192 } },
            { id: 'user-sibling' },
          ],
        },
      }),
    );
    await fsp.writeFile(
      workspacePath,
      JSON.stringify({
        $version: 4,
        modelProviders: { gemini: [{ id: 'workspace-model' }] },
      }),
    );
    const workspaceBefore = await fsp.readFile(workspacePath, 'utf8');
    const primaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
    const siblingReload = vi.fn().mockResolvedValue({ status: 'applied' });
    const bridge = fakeBridge();
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-r3',
        workspaceCwd: workspace,
        primary: true,
        bridge,
        workspaceService: {
          reloadModelProviders: primaryReload,
        } as unknown as DaemonWorkspaceService,
      }),
      makeWorkspaceRuntimeForTest({
        workspaceId: 'sibling-r3',
        workspaceCwd: sibling,
        primary: false,
        bridge: fakeBridge(),
        workspaceService: {
          reloadModelProviders: siblingReload,
        } as unknown as DaemonWorkspaceService,
      }),
    ]);
    const load = () =>
      loadModelSettings(workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      });
    const app = createServeApp(
      { ...baseOpts, token: 'tkn', workspace },
      undefined,
      {
        bridge,
        workspaceRegistry: registry,
        persistSettings: async (_cwd, writes, assertOpen) =>
          load().setValues(writes, undefined, assertOpen),
      },
    );
    try {
      const listed = await request(app)
        .get('/workspace/models')
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170');
      expect(listed.status).toBe(200);
      const target = listed.body.models.find(
        (m: { modelId: string }) =>
          m.modelId ===
          (method === 'delete-workspace' ? 'workspace-model' : 'user-model'),
      );
      const query =
        method === 'patch'
          ? request(app).patch('/workspace/models')
          : request(app).delete('/workspace/models');
      const res = await query
        .set('Authorization', 'Bearer tkn')
        .set('Host', '127.0.0.1:4170')
        .send(
          method === 'patch'
            ? { key: target.key, contextWindowSize: 65536 }
            : target,
        );
      const after = JSON.parse(await fsp.readFile(userPath, 'utf8'));
      expect(res.status).toBe(200);
      expect(res.body.runtimeSync.status).toBe('applied');
      if (method === 'delete-workspace') {
        expect(
          JSON.parse(await fsp.readFile(workspacePath, 'utf8')).modelProviders,
        ).toEqual({ gemini: [] });
        expect(after.voiceModel).toBe('');
        expect(
          after.modelProviders.openai.map((m: { id: string }) => m.id),
        ).toEqual(['user-model', 'user-sibling']);
      } else {
        expect(await fsp.readFile(workspacePath, 'utf8')).toBe(workspaceBefore);
      }
      if (method === 'patch')
        expect(
          after.modelProviders.openai[0].generationConfig.contextWindowSize,
        ).toBe(65536);
      else if (method === 'delete')
        expect(
          after.modelProviders.openai.map((m: { id: string }) => m.id),
        ).toEqual(['user-sibling']);
      expect(primaryReload).toHaveBeenCalledOnce();
      expect(siblingReload).toHaveBeenCalledOnce();
    } finally {
      await stopCreatedApps();
      vi.unstubAllEnvs();
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

describe('createServeApp workspace permissions status routes', () => {
  describe('read-only status routes', () => {
    it('registers workspace permissions without settings persistence and requires a live session for writes', async () => {
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-permissions-readonly-'),
      );
      try {
        const expectedWorkspaceCwd = await fsp.realpath(wsRoot);
        const bridge = fakeBridge();
        const invokeWorkspaceCommand = vi.fn(async () => {
          throw new SessionNotFoundError('workspace-command:qwen/permissions');
        });
        bridge.invokeWorkspaceCommand = invokeWorkspaceCommand;
        const app = createServeApp(
          { ...baseOpts, workspace: wsRoot, token: 'secret' },
          undefined,
          { bridge, statusProvider: fakeStatusProvider },
        );

        const read = await request(app)
          .get('/workspace/permissions')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(read.status).toBe(200);
        expect(read.body.v).toBe(1);

        const write = await request(app)
          .post('/workspace/permissions')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({
            scope: 'user',
            ruleType: 'allow',
            rules: ['Bash(git status)'],
          });
        expect(write.status).toBe(409);
        expect(write.body.code).toBe('permission_session_required');
        expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
          'qwen/permissions/setRules',
          {
            cwd: expectedWorkspaceCwd,
            scope: 'user',
            ruleType: 'allow',
            rules: ['Bash(git status)'],
          },
        );
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('returns workspace MCP status from the bridge', async () => {
      expectFixtureIntervalsReleased();
      const payload: ServeWorkspaceMcpStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        discoveryState: 'completed',
        servers: [
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'docs',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
            description: 'Docs server',
          },
        ],
      };
      const bridge = fakeBridge({ workspaceMcpImpl: async () => payload });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, statusProvider: fakeStatusProvider },
      );
      const res = await request(app)
        .get('/workspace/mcp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(payload);
      expect(bridge.workspaceMcpCalls).toBe(1);
    });

    it('round-trips PR 14 budget fields on /workspace/mcp', async () => {
      // Issue #4175 PR 14. The route is a thin JSON forwarder, so the
      // assertion is structural: the new fields (`clientCount`,
      // `clientBudget`, `budgetMode`, `budgets[]`, per-server
      // `disabledReason`) must survive verbatim. Catches future
      // serialization regressions that drop unknown optional fields.
      const payload: ServeWorkspaceMcpStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        discoveryState: 'completed',
        clientCount: 3,
        clientBudget: 2,
        budgetMode: 'enforce',
        budgets: [
          {
            kind: 'mcp_budget',
            scope: 'session',
            status: 'error',
            errorKind: 'budget_exhausted',
            hint: 'Raise --mcp-client-budget or remove servers.',
            liveCount: 2,
            budget: 2,
            mode: 'enforce',
            refusedCount: 1,
          },
        ],
        servers: [
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'a',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'b',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
          {
            kind: 'mcp_server',
            status: 'error',
            errorKind: 'budget_exhausted',
            hint: 'Raise --mcp-client-budget or remove servers from mcpServers config.',
            name: 'c',
            mcpStatus: 'disconnected',
            transport: 'stdio',
            disabled: false,
            disabledReason: 'budget',
          },
        ],
      };
      const bridge = fakeBridge({ workspaceMcpImpl: async () => payload });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/mcp')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(payload);
      expect(res.body.budgets).toHaveLength(1);
      expect(res.body.budgets[0]).toMatchObject({
        kind: 'mcp_budget',
        scope: 'session',
        status: 'error',
        errorKind: 'budget_exhausted',
        refusedCount: 1,
      });
      expect(res.body.servers[2].disabledReason).toBe('budget');
    });

    it('returns workspace skills from the bridge and providers from daemon-local settings', async () => {
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-providers-'),
      );
      const previousQwenHome = process.env['QWEN_HOME'];
      const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      const previousSystemSettings =
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      const previousSystemDefaults =
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
      const skills: ServeWorkspaceSkillsStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'project',
            modelInvocable: true,
          },
        ],
      };
      try {
        process.env['QWEN_HOME'] = path.join(tempHome, 'home');
        process.env['QWEN_RUNTIME_DIR'] = path.join(tempHome, 'runtime');
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
          tempHome,
          'system-settings.json',
        );
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
          tempHome,
          'system-defaults.json',
        );
        resetHomeEnvBootstrapForTesting();

        const bridge = fakeBridge({
          workspaceSkillsImpl: async () => skills,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const skillsRes = await request(app)
          .get('/workspace/skills')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        const providersRes = await request(app)
          .get('/workspace/providers')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(skillsRes.status).toBe(200);
        expect(skillsRes.body).toEqual({
          ...skills,
          snapshot: {
            observedAt: expect.any(Number),
            ageMs: expect.any(Number),
            stale: expect.any(Boolean),
            refreshing: false,
          },
        });
        expect(skillsRes.body.snapshot.ageMs).toBeGreaterThanOrEqual(0);
        expect(providersRes.status).toBe(200);
        expect(providersRes.body).toMatchObject({
          v: 1,
          workspaceCwd: WS_BOUND,
          initialized: true,
          acpChannelLive: false,
        });
        expect(providersRes.body.providers.length).toBeGreaterThan(0);
        expect(bridge.workspaceSkillsCalls).toBe(1);
        expect(bridge.workspaceProvidersCalls).toBe(0);
      } finally {
        restoreEnv('QWEN_HOME', previousQwenHome);
        restoreEnv('QWEN_RUNTIME_DIR', previousRuntimeDir);
        restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', previousSystemSettings);
        restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', previousSystemDefaults);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(tempHome, { recursive: true, force: true });
      }
    });

    it('mounts primary workspace runtime status and ensure routes', async () => {
      let snapshot = {
        state: 'cold' as const,
        runtimeLive: false,
        runtimeEpoch: 0,
        activeWork: false,
      };
      const bridge = Object.assign(fakeBridge(), {
        getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
        preheat: vi.fn(async () => {
          snapshot = {
            state: 'idle' as const,
            runtimeLive: true,
            runtimeEpoch: 1,
            activeWork: false,
          };
        }),
      });
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, workspaceRegistry },
      );

      const before = await request(app)
        .get('/workspace/runtime/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({ state: 'cold', runtimeEpoch: 0 });

      const ensured = await request(app)
        .post('/workspace/runtime/ensure')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(ensured.status).toBe(200);
      expect(ensured.body).toMatchObject({ state: 'idle', runtimeEpoch: 1 });
      expect(bridge.preheat).toHaveBeenCalledWith({ keepAliveMs: 600_000 });
    });

    it('rejects workspace ACP preheat timeouts above the route cap', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat?timeoutMs=60001')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_timeout',
        error: '`timeoutMs` must be a positive integer no greater than 60000',
      });
    });

    it.each([
      '/workspace/acp/preheat?timeoutMs=',
      '/workspace/acp/preheat?timeoutMs=1&timeoutMs=2',
    ])('rejects malformed workspace ACP preheat timeout %s', async (path) => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post(path)
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_timeout',
        error: '`timeoutMs` must be a positive integer no greater than 60000',
      });
    });

    it('returns workspace ACP preheat status without a timeout override', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: false,
        channelLive: false,
      });
      expect(typeof res.body.durationMs).toBe('number');
    });

    it('returns workspace ACP preheat status with a valid timeout override', async () => {
      const bridge = fakeBridge();
      const opts = { ...baseOpts, workspace: WS_BOUND, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });

      const res = await request(app)
        .post('/workspace/acp/preheat?timeoutMs=5000')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: false,
        channelLive: false,
      });
      expect(typeof res.body.durationMs).toBe('number');
    });

    it('allows loopback mutation auth before preheating the ACP child', async () => {
      const preheatAcpChild = vi.fn().mockResolvedValue({
        ready: true,
        channelLive: true,
        durationMs: 0,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge: fakeBridge(),
          workspace: {
            preheatAcpChild,
          } as unknown as DaemonWorkspaceService,
        },
      );

      const res = await request(app)
        .post('/workspace/acp/preheat')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ready: true,
        channelLive: true,
      });
      expect(preheatAcpChild).toHaveBeenCalledOnce();
    });

    it('returns workspace ACP channel status', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/workspace/acp/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ channelLive: false });
    });

    it('returns workspace tools status from the bridge', async () => {
      const tools: ServeWorkspaceToolsStatus = {
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: true,
        tools: [
          {
            name: 'ReadFile',
            displayName: 'Read',
            description: 'Read a file',
            enabled: true,
          },
          {
            name: 'Shell',
            displayName: 'Shell',
            description: 'Run shell commands',
            enabled: false,
          },
        ],
      };
      const bridge = fakeBridge({ workspaceToolsImpl: async () => tools });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/tools')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(tools);
      expect(bridge.workspaceToolsCalls).toBe(1);
    });

    it('returns workspace env status from the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/env')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: false,
      });
      expect(res.body.cells.length).toBeGreaterThan(0);
    });

    it('returns workspace preflight status from the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/preflight')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: false,
      });
      const cells = res.body.cells as Array<{
        kind: string;
        status: string;
        locality: string;
      }>;
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.some((c) => c.locality === 'daemon')).toBe(true);
      expect(
        cells
          .filter((c) => c.locality === 'acp')
          .every((c) => c.status === 'not_started'),
      ).toBe(true);
    });

    it('keeps a failing rg probe private and logs it once across preflight polls', async () => {
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), daemonLog },
      );
      const message =
        'Command failed: /private/bin/rg\n<jemalloc>: Unsupported system page size';
      const probe = vi
        .spyOn(ripgrep, 'canUseRipgrep')
        .mockImplementation(async () => {
          throw new Error(message);
        });
      try {
        for (let i = 0; i < 2; i++) {
          const res = await request(app)
            .get('/workspace/preflight')
            .set('Host', `127.0.0.1:${baseOpts.port}`);
          expect(res.status).toBe(200);
          expect(res.body.cells).toContainEqual({
            kind: 'ripgrep',
            locality: 'daemon',
            status: 'error',
            error: 'Ripgrep could not run.',
            hint: expect.stringContaining('See the daemon log'),
          });
          expect(res.text).not.toMatch(/jemalloc|private\/bin/);
        }
        expect(probe).toHaveBeenCalledTimes(2);
        expect(daemonLog.error).toHaveBeenCalledExactlyOnceWith(
          'Ripgrep availability check failed',
          expect.objectContaining({ message }),
        );
      } finally {
        probe.mockRestore();
      }
    });

    it.each([true, false])('hooks write gate: paired=%s', async (paired) => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', experimentalPairedEngines: paired },
        undefined,
        { bridge, persistSetting: vi.fn(), persistSettings: vi.fn() },
      );
      const res = await request(app)
        .patch('/workspace/hooks/state')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ scope: 'user', disableAllHooks: true });
      expect(res.status).toBe(paired ? 404 : 200);
      const get = await request(app)
        .get('/workspace/hooks')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(get.body.writable).toBe(paired ? false : true);
    });

    it('returns session hooks status from the bridge', async () => {
      const hooks: ServeSessionHooksStatus = {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        disabled: false,
        hooks: [],
      };
      const bridge = fakeBridge({
        sessionHooksImpl: async () => hooks,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/session/s-1/hooks')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(hooks);
      expect(bridge.sessionHooksCalls).toEqual(['s-1']);
    });
  });
});
