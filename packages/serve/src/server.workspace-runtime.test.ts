/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  restoreEnv,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  nonTrustedEmbedOpts,
  WS_BOUND,
  expectFixtureIntervalsReleased,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';
import { ChannelWorkerControlError } from './channel-worker-manager.js';
import type { ChannelWorkerControlState } from './channel-worker-manager.js';
import { ChannelControlWorkspaceLimitError } from './channel-control-capacity.js';
import * as coreAtomicFileWrite from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import type { ServeOptions } from './types.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /workspace/init (#4175 Wave 4 PR 17)', () => {
    const auth = (req: request.Test, port: number): request.Test =>
      req
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', 'Bearer secret');

    it('401 on a non-trusted no-token embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });
      const res = await request(app)
        .post('/workspace/init')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
    });

    it('executes workspace init on trusted loopback without a token', async () => {
      // Use a real temp directory so the workspace service can perform
      // filesystem operations.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-test-'),
      );
      try {
        const bridge = fakeBridge();
        const opts: ServeOptions = {
          ...baseOpts,
          workspace: wsRoot,
        };
        const app = createServeApp(opts, undefined, { bridge });
        const res = await request(app)
          .post('/workspace/init')
          .set('Host', `127.0.0.1:${opts.port}`)
          .send({});
        expect(res.status).toBe(200);
        expect(res.body.action).toBe('created');
        expect(res.body.path).toContain('QWEN.md');
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('forwards force:true to the bridge', async () => {
      // Create a workspace with an existing non-empty QWEN.md to trigger
      // the conflict → force:true overwrite path.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-force-'),
      );
      try {
        await fsp.writeFile(path.join(wsRoot, 'QWEN.md'), 'existing content');
        const bridge = fakeBridge();
        const opts: ServeOptions = {
          ...baseOpts,
          token: 'secret',
          workspace: wsRoot,
        };
        const app = createServeApp(opts, undefined, { bridge });
        const res = await auth(
          request(app).post('/workspace/init'),
          opts.port,
        ).send({ force: true });
        expect(res.status).toBe(200);
        expect(res.body.action).toBe('overwrote');
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('passes client identity into the bridge', async () => {
      // #4282 fold-in 1 (gpt-5.5 C2): the workspace mutation route
      // validates `X-Qwen-Client-Id` against `bridge.knownClientIds()`.
      // Register `client-1` so the validation succeeds and the request
      // goes through without a 400.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-client-'),
      );
      try {
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const opts: ServeOptions = {
          ...baseOpts,
          token: 'secret',
          workspace: wsRoot,
        };
        const app = createServeApp(opts, undefined, { bridge });
        const res = await auth(request(app).post('/workspace/init'), opts.port)
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});
        // Verify the request succeeds — the workspace service receives
        // the originator through the request context.
        expect(res.status).toBe(200);
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('400 invalid_client_id when X-Qwen-Client-Id is not in knownClientIds', async () => {
      // #4282 fold-in 1 (gpt-5.5 C2): the validator rejects forged
      // headers with a structured 400 instead of stamping the
      // originator on the SSE event.
      const bridge = fakeBridge();
      const opts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });
      const res = await auth(request(app).post('/workspace/init'), opts.port)
        .set('X-Qwen-Client-Id', 'forged-client')
        .send({});
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        clientId: 'forged-client',
      });
    });

    it('400 when force is non-boolean', async () => {
      const bridge = fakeBridge();
      const opts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(opts, undefined, { bridge });
      const res = await auth(
        request(app).post('/workspace/init'),
        opts.port,
      ).send({ force: 'yes' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_force_flag');
    });

    it('409 with structured payload when bridge throws WorkspaceInitConflictError', async () => {
      // Create a workspace with existing non-empty content and do NOT
      // pass force:true — the workspace service raises 409.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-conflict-'),
      );
      try {
        await fsp.writeFile(
          path.join(wsRoot, 'QWEN.md'),
          'non-empty content here',
        );
        const bridge = fakeBridge();
        const opts: ServeOptions = {
          ...baseOpts,
          token: 'secret',
          workspace: wsRoot,
        };
        const app = createServeApp(opts, undefined, { bridge });
        const res = await auth(
          request(app).post('/workspace/init'),
          opts.port,
        ).send({});
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({
          code: 'workspace_init_conflict',
        });
        expect(res.body.path).toContain('QWEN.md');
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('400 + code:workspace_init_path_escape on WorkspaceInitPathEscapeError (#4297 fold-in 1, addresses #3260501161)', async () => {
      // The workspace service raises path-escape when the configured
      // contextFilename resolves outside the workspace.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-escape-'),
      );
      try {
        const bridge = fakeBridge();
        const opts: ServeOptions = {
          ...baseOpts,
          token: 'secret',
          workspace: wsRoot,
        };
        const app = createServeApp(opts, undefined, {
          bridge,
          contextFilename: '../outside.md',
        });
        const res = await auth(
          request(app).post('/workspace/init'),
          opts.port,
        ).send({});
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          code: 'workspace_init_path_escape',
          filename: '../outside.md',
        });
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });

    it('400 + code:workspace_init_symlink on WorkspaceInitSymlinkError (#4297 fold-in 1)', async () => {
      // Create a workspace where the target context file is a symlink.
      const wsRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-init-symlink-'),
      );
      try {
        const outsideDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-init-outside-'),
        );
        try {
          await fsp.writeFile(path.join(outsideDir, 'target.md'), 'outside');
          await fsp.symlink(
            path.join(outsideDir, 'target.md'),
            path.join(wsRoot, 'QWEN.md'),
          );
          const bridge = fakeBridge();
          const opts: ServeOptions = {
            ...baseOpts,
            token: 'secret',
            workspace: wsRoot,
          };
          const app = createServeApp(opts, undefined, { bridge });
          const res = await auth(
            request(app).post('/workspace/init'),
            opts.port,
          ).send({});
          expect(res.status).toBe(400);
          expect(res.body).toMatchObject({
            code: 'workspace_init_symlink',
            kind: 'target',
          });
        } finally {
          await fsp.rm(outsideDir, { recursive: true, force: true });
        }
      } finally {
        await fsp.rm(wsRoot, { recursive: true, force: true });
      }
    });
  });

  describe('POST /workspace/reload', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('fails closed before calling the workspace service in a non-trusted embed', async () => {
      const reload = vi.fn();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        workspace: {
          reload,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await request(app)
        .post('/workspace/reload')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(reload).not.toHaveBeenCalled();
    });

    it('passes validated client identity and refreshes cached serve features', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-reload-capabilities-'),
      );
      const reload = vi.fn(async () => {
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-asr-flash',
                  baseUrl: 'http://127.0.0.1:65535/v1',
                },
              ],
            },
          }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();
        return {
          env: {
            reloaded: true,
            changedKeys: [],
            providerRefresh: {
              refreshed: 0,
              failed: 0,
            },
          },
          changedKeys: [],
          childReloaded: true,
        };
      });
      try {
        process.env['QWEN_HOME'] = tempHome;
        resetHomeEnvBootstrapForTesting();
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(tokenOpts, undefined, {
          bridge,
          boundWorkspace: WS_BOUND,
          workspace: {
            reload,
          } as unknown as DaemonWorkspaceService,
        });

        const before = await auth(request(app).get('/capabilities'));
        expect(before.status).toBe(200);
        expect(before.body.features).not.toContain(
          'workspace_voice_transcription',
        );

        const res = await auth(request(app).post('/workspace/reload'))
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});
        expect(res.status).toBe(200);
        expect(reload).toHaveBeenCalledWith(
          expect.objectContaining({
            route: 'POST /workspace/reload',
            originatorClientId: 'client-1',
            workspaceCwd: WS_BOUND,
          }),
        );

        const after = await auth(request(app).get('/capabilities'));
        expect(after.status).toBe(200);
        expect(after.body.features).toContain('workspace_voice_transcription');
      } finally {
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('maps workspace service reload failures through sendBridgeError', async () => {
      const daemonLog = fakeDaemonLog();
      const reload = vi.fn(async () => {
        throw new Error('reload failed');
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        daemonLog,
        boundWorkspace: WS_BOUND,
        workspace: {
          reload,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await auth(request(app).post('/workspace/reload')).send({});

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'reload failed' });
      expect(reload).toHaveBeenCalledWith(
        expect.objectContaining({
          route: 'POST /workspace/reload',
          workspaceCwd: WS_BOUND,
        }),
      );
      expect(daemonLog.error).toHaveBeenCalledWith(
        'reload failed',
        expect.any(Error),
        expect.objectContaining({
          route: 'POST /workspace/reload',
        }),
      );
    });
  });

  describe('POST /workspace/notify', () => {
    const notification = {
      text: 'service unavailable',
      delivery: {
        kind: 'channel',
        target: {
          channelName: 'dingtalk',
          type: 'user',
          id: 'user-1',
        },
      },
    };

    it('fails closed before delivery in a non-trusted embed', async () => {
      const deliverChannelMessage = vi.fn();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        primaryWorkspaceTrusted: true,
        deliverChannelMessage,
      });

      const response = await request(app)
        .post('/workspace/notify')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send(notification);

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('token_required');
      expect(deliverChannelMessage).not.toHaveBeenCalled();
    });

    it('delivers synchronously through the exact bound workspace', async () => {
      const opts: ServeOptions = { ...baseOpts, token: 'secret' };
      const deliverChannelMessage = vi.fn(async () => ({
        delivered: true as const,
      }));
      const app = createServeApp(opts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        primaryWorkspaceTrusted: true,
        deliverChannelMessage,
      });

      const response = await request(app)
        .post('/workspace/notify')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret')
        .send(notification);
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${opts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(response.status).toBe(200);
      expect(deliverChannelMessage).toHaveBeenCalledWith(
        WS_BOUND,
        expect.objectContaining({
          deliveryId: response.body.deliveryId,
          channelName: 'dingtalk',
          text: 'service unavailable',
        }),
      );
      expect(capabilities.body.features).toContain('channel_delivery');
    });
  });

  describe('/workspace/channel runtime control', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
    const disabled = (): ChannelWorkerControlState => ({
      enabled: false,
      selection: null,
      transition: 'idle',
      workers: [],
    });
    const running = (): ChannelWorkerControlState => ({
      enabled: true,
      selection: { mode: 'names', names: ['telegram'] },
      transition: 'idle',
      workers: [
        {
          enabled: true,
          state: 'running',
          channels: ['telegram'],
          workspaceId: 'primary',
          workspaceCwd: WS_BOUND,
          primary: true,
        },
      ],
    });

    it('returns 409 for a channel control owner capacity rejection', async () => {
      const state = disabled();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async () => {
          throw new ChannelControlWorkspaceLimitError();
        }),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
      });
      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'names', names: ['bot'] },
      });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe(
        'channel_control_workspace_limit_reached',
      );
    });

    it('exposes disabled state and advertises control but not reload', async () => {
      let state = disabled();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async (selection) => {
          state = { ...running(), selection };
          return {
            changed: true,
            replaced: false,
            partial: false,
            state,
          };
        }),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => ({
          enabled: false,
          state: 'disabled',
          channels: [],
        })),
      });

      const control = await auth(request(app).get('/workspace/channel'));
      expect(control.status).toBe(200);
      expect(control.body).toEqual(disabled());

      const capabilities = await auth(request(app).get('/capabilities'));
      expect(capabilities.body.features).toContain('channel_control');
      expect(capabilities.body.features).not.toContain('channel_reload');
    });

    it('does not advertise reload for degraded manager states', async () => {
      for (const state of [
        {
          enabled: true,
          selection: null,
          transition: 'idle',
          workers: [],
        },
        {
          enabled: true,
          selection: { mode: 'names', names: ['telegram'] },
          transition: 'idle',
          workers: [],
        },
      ] satisfies ChannelWorkerControlState[]) {
        const app = createServeApp(tokenOpts, undefined, {
          bridge: fakeBridge(),
          boundWorkspace: WS_BOUND,
          getChannelWorkerControl: () => state,
          setChannelWorkerSelection: vi.fn(),
          stopChannelWorker: vi.fn(),
          reloadChannelWorker: vi.fn(),
        });

        const capabilities = await auth(request(app).get('/capabilities'));
        expect(capabilities.body.features).toContain('channel_control');
        expect(capabilities.body.features).not.toContain('channel_reload');
      }
    });

    it('fails closed before channel mutation in a non-trusted embed', async () => {
      const state = disabled();
      const setSelection = vi.fn();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: setSelection,
        stopChannelWorker: vi.fn(),
        reloadChannelWorker: vi.fn(),
      });

      const response = await request(app)
        .put('/workspace/channel')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ selection: { mode: 'all' } });

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('token_required');
      expect(setSelection).not.toHaveBeenCalled();
    });

    it('strict-gates PUT and normalizes names without sorting them', async () => {
      let state = disabled();
      const setSelection = vi.fn(async (selection) => {
        state = { ...running(), selection };
        return {
          changed: true,
          replaced: false,
          partial: false,
          state,
          created: true,
        };
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: setSelection,
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => state.workers[0]!),
      });

      const unauthenticated = await request(app)
        .put('/workspace/channel')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .send({ selection: { mode: 'all' } });
      expect(unauthenticated.status).toBe(401);
      expect(setSelection).not.toHaveBeenCalled();

      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: {
          mode: 'names',
          names: [' discord ', 'telegram', 'discord'],
        },
      });
      expect(response.status).toBe(201);
      expect(response.body).not.toHaveProperty('created');
      expect(setSelection).toHaveBeenCalledWith({
        mode: 'names',
        names: ['discord', 'telegram'],
      });
    });

    it('rejects empty and mixed all selections before changing workers', async () => {
      const setSelection = vi.fn();
      const state = disabled();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: setSelection,
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => ({
          enabled: false,
          state: 'disabled',
          channels: [],
        })),
      });

      for (const selection of [
        { mode: 'names', names: [] },
        { mode: 'all', names: ['telegram'] },
      ]) {
        const response = await auth(
          request(app).put('/workspace/channel'),
        ).send({ selection });
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('invalid_channel_selection');
      }
      expect(setSelection).not.toHaveBeenCalled();
    });

    it('filters and redacts typed start failure details', async () => {
      const state = running();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async () => {
          throw new ChannelWorkerControlError(
            'channel_worker_start_failed',
            '\u001b[31mtoken=start-secret\tfailed\u001b[0m',
            {
              rolledBack: false,
              rollbackError: 'token=rollback-secret',
              startupFailures: [
                {
                  workspaceCwd: WS_BOUND,
                  channel: 'telegram',
                  phase: 'connect',
                  code: 'ECONNREFUSED',
                  message:
                    'Authorization: Bearer provider-secret connection refused',
                },
                {
                  workspaceCwd: WS_BOUND,
                  channel: 42,
                  phase: 'connect',
                  message: 'malformed',
                } as never,
              ],
              startupFailuresTruncated: true,
            },
          );
        }),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => state.workers[0]!),
      });

      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'all' },
      });

      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        error: 'token=<redacted>',
        code: 'channel_worker_start_failed',
        rolledBack: false,
        startupFailuresTruncated: true,
        startupFailures: [
          {
            workspaceCwd: WS_BOUND,
            channel: 'telegram',
            phase: 'connect',
            code: 'ECONNREFUSED',
          },
        ],
        state,
      });
      expect(JSON.stringify(response.body)).not.toContain('start-secret');
      expect(JSON.stringify(response.body)).not.toContain('rollback-secret');
      expect(JSON.stringify(response.body)).not.toContain('provider-secret');
    });

    it('omits startup failure fields when every entry is malformed', async () => {
      const state = running();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async () => {
          throw new ChannelWorkerControlError(
            'channel_worker_start_failed',
            'Channel worker failed to start.',
            {
              startupFailures: [
                {
                  workspaceCwd: WS_BOUND,
                  channel: 42,
                  phase: 'connect',
                  message: 'malformed',
                } as never,
              ],
              startupFailuresTruncated: true,
            },
          );
        }),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => state.workers[0]!),
      });

      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'all' },
      });

      expect(response.status).toBe(502);
      expect(response.body).not.toHaveProperty('startupFailures');
      expect(response.body).not.toHaveProperty('startupFailuresTruncated');
    });

    it('exposes partial startup failures in current control snapshots', async () => {
      const state = running();
      state.workers[0] = {
        ...state.workers[0]!,
        channels: ['telegram'],
        requestedChannels: ['telegram', 'feishu'],
        startupFailures: [
          {
            channel: 'feishu',
            phase: 'connect',
            code: 'ECONNREFUSED',
            message: 'connection refused',
          },
        ],
      };
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async () => ({
          changed: true,
          replaced: false,
          partial: true,
          state,
        })),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => state.workers[0]!),
      });

      const put = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'all' },
      });
      const get = await auth(request(app).get('/workspace/channel'));

      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({
        partial: true,
        state: {
          workers: [
            expect.objectContaining({
              startupFailures: [
                expect.objectContaining({
                  channel: 'feishu',
                  message: 'connection refused',
                }),
              ],
            }),
          ],
        },
      });
      expect(get.body).toEqual(state);
    });

    it('maps untrusted workspace failures to 403', async () => {
      const state = disabled();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(async () => {
          throw Object.assign(new Error('Workspace is not trusted.'), {
            code: 'untrusted_workspace',
          });
        }),
        stopChannelWorker: vi.fn(async () => ({ changed: false, state })),
        reloadChannelWorker: vi.fn(async () => ({
          enabled: false,
          state: 'disabled',
          channels: [],
        })),
      });

      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'all' },
      });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      });
    });

    it('maps a pre-manager daemon draining gate to the stable 503 error', async () => {
      const state = disabled();
      const setSelection = vi.fn();
      const stopChannelWorker = vi.fn();
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        isChannelControlDraining: () => true,
        setChannelWorkerSelection: setSelection,
        stopChannelWorker,
        reloadChannelWorker: vi.fn(async () => ({
          enabled: false,
          state: 'disabled',
          channels: [],
        })),
      });

      const response = await auth(request(app).put('/workspace/channel')).send({
        selection: { mode: 'all' },
      });

      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        code: 'daemon_draining',
        state,
      });
      const stopped = await auth(request(app).delete('/workspace/channel'));
      expect(stopped.status).toBe(503);
      expect(stopped.body).toMatchObject({ code: 'daemon_draining', state });
      expect(setSelection).not.toHaveBeenCalled();
      expect(stopChannelWorker).not.toHaveBeenCalled();
    });

    it('stops idempotently and removes channel_reload dynamically', async () => {
      let state = running();
      const stop = vi.fn(async () => {
        const changed = state.enabled;
        state = disabled();
        return { changed, state };
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerControl: () => state,
        setChannelWorkerSelection: vi.fn(),
        stopChannelWorker: stop,
        reloadChannelWorker: vi.fn(async () => state.workers[0]!),
      });

      const first = await auth(request(app).delete('/workspace/channel'));
      const second = await auth(request(app).delete('/workspace/channel'));
      expect(first.body).toMatchObject({ changed: true, state: disabled() });
      expect(second.body).toMatchObject({ changed: false, state: disabled() });

      const capabilities = await auth(request(app).get('/capabilities'));
      expect(capabilities.body.features).toContain('channel_control');
      expect(capabilities.body.features).not.toContain('channel_reload');
    });
  });

  describe('POST /workspace/channel/reload', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
    const runningSnapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      channels: ['telegram'],
      pid: 4321,
    };
    const disabledSnapshot: ChannelWorkerSnapshot = {
      enabled: false,
      state: 'disabled',
      channels: [],
    };

    it('fails closed before channel reload in a non-trusted embed', async () => {
      const reloadChannelWorker = vi.fn(async () => runningSnapshot);
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        reloadChannelWorker,
      });

      const res = await request(app)
        .post('/workspace/channel/reload')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(reloadChannelWorker).not.toHaveBeenCalled();
    });

    it('reloads the channel worker and returns the post-reload snapshot', async () => {
      const reloadedSnapshot: ChannelWorkerSnapshot = {
        ...runningSnapshot,
        pid: 9999,
        restartCount: 1,
      };
      const reloadChannelWorker = vi.fn(async () => reloadedSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ reloaded: true, worker: reloadedSnapshot });
      expect(reloadChannelWorker).toHaveBeenCalledTimes(1);
    });

    it('returns 409 when no channel worker is enabled', async () => {
      const reloadChannelWorker = vi.fn(async () => disabledSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => disabledSnapshot,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('channel_worker_not_enabled');
      expect(reloadChannelWorker).not.toHaveBeenCalled();
    });

    it('returns 503 before the disabled reload precheck while draining', async () => {
      const reloadChannelWorker = vi.fn(async () => disabledSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => disabledSnapshot,
        isChannelControlDraining: () => true,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('daemon_draining');
      expect(reloadChannelWorker).not.toHaveBeenCalled();
    });

    it('waits on reload instead of returning 409 while the manager initializes', async () => {
      const reloadChannelWorker = vi.fn(async () => runningSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => disabledSnapshot,
        isChannelControlInitializing: () => true,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(200);
      expect(reloadChannelWorker).toHaveBeenCalledTimes(1);
    });

    it('returns 409 when every workspace worker is disabled', async () => {
      const reloadChannelWorker = vi.fn(async () => disabledSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        getChannelWorkerSnapshots: () => [
          {
            ...disabledSnapshot,
            workspaceId: 'primary',
            workspaceCwd: WS_BOUND,
            primary: true,
          },
        ],
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('channel_worker_not_enabled');
      expect(reloadChannelWorker).not.toHaveBeenCalled();
    });

    it('reloads when only a non-primary workspace worker is enabled', async () => {
      const secondarySnapshot = {
        ...runningSnapshot,
        workspaceId: 'secondary',
        workspaceCwd: '/work/secondary',
        primary: false,
      };
      const reloadChannelWorker = vi.fn(async () => secondarySnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => disabledSnapshot,
        getChannelWorkerSnapshots: () => [secondarySnapshot],
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ reloaded: true, worker: secondarySnapshot });
      expect(reloadChannelWorker).toHaveBeenCalledTimes(1);
    });

    it('falls back to the legacy snapshot when the worker list is empty', async () => {
      const reloadChannelWorker = vi.fn(async () => runningSnapshot);
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        getChannelWorkerSnapshots: () => [],
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(200);
      expect(reloadChannelWorker).toHaveBeenCalledTimes(1);
    });

    it('maps relaunch failures through sendBridgeError', async () => {
      const reloadChannelWorker = vi.fn(async () => {
        throw new Error('relaunch failed');
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'relaunch failed' });
      expect(reloadChannelWorker).toHaveBeenCalledTimes(1);
    });

    it('returns typed and redacted reload start failures', async () => {
      const reloadChannelWorker = vi.fn(async () => {
        throw new ChannelWorkerControlError(
          'channel_worker_start_failed',
          'token=reload-secret',
          { rolledBack: false, rollbackError: 'token=rollback-secret' },
        );
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        reloadChannelWorker,
      });

      const res = await auth(
        request(app).post('/workspace/channel/reload'),
      ).send({});

      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        code: 'channel_worker_start_failed',
        rolledBack: false,
      });
      expect(JSON.stringify(res.body)).not.toContain('reload-secret');
      expect(JSON.stringify(res.body)).not.toContain('rollback-secret');
    });

    it('advertises channel_reload only when the reload dep is wired', async () => {
      const withWorker = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
        reloadChannelWorker: vi.fn(async () => runningSnapshot),
      });
      const withCaps = await auth(request(withWorker).get('/capabilities'));
      expect(withCaps.body.features).toContain('channel_reload');

      const withoutWorker = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
      });
      const withoutCaps = await auth(
        request(withoutWorker).get('/capabilities'),
      );
      expect(withoutCaps.body.features).not.toContain('channel_reload');

      // Asymmetric deps must NOT advertise: the route needs both
      // getChannelWorkerSnapshot and reloadChannelWorker, so the capability
      // must not appear when only one is wired (else it would advertise while
      // the route 404s).
      const onlyReload = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        reloadChannelWorker: vi.fn(async () => runningSnapshot),
      });
      const onlyReloadCaps = await auth(
        request(onlyReload).get('/capabilities'),
      );
      expect(onlyReloadCaps.body.features).not.toContain('channel_reload');

      const onlySnapshot = createServeApp(tokenOpts, undefined, {
        bridge: fakeBridge(),
        boundWorkspace: WS_BOUND,
        getChannelWorkerSnapshot: () => runningSnapshot,
      });
      const onlySnapshotCaps = await auth(
        request(onlySnapshot).get('/capabilities'),
      );
      expect(onlySnapshotCaps.body.features).not.toContain('channel_reload');
    });
  });

  describe('workspace trust routes', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
    const trustStatus = {
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      folderTrustEnabled: true,
      effective: { state: 'trusted' as const, source: 'file' as const },
      explicitTrustLevel: 'TRUST_FOLDER' as const,
      requiresDaemonRestartForChanges: true,
    };

    it('GET /workspace/trust returns current trust status', async () => {
      const getWorkspaceTrustStatus = vi.fn(async () => trustStatus);
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await request(app)
        .get('/workspace/trust')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(trustStatus);
      expect(getWorkspaceTrustStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          route: 'GET /workspace/trust',
          workspaceCwd: WS_BOUND,
        }),
      );
    });

    it('maps an in-flight trust status generation close to retryable 503', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus: vi.fn(async () => {
            throw Object.assign(new Error('generation closed'), {
              code: 'workspace_generation_closed',
            });
          }),
        } as unknown as DaemonWorkspaceService,
      });

      const res = await request(app)
        .get('/workspace/trust')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.body.code).toBe('workspace_runtime_unavailable');
    });

    it('GET /workspace/trust v2 reports reconciliation states', async () => {
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        trusted: true,
        bridge,
      });
      runtime.workspaceService = {
        getWorkspaceTrustStatus: vi.fn(async () => trustStatus),
      } as unknown as DaemonWorkspaceService;
      const workspaceRegistry = createWorkspaceRegistry([runtime]);
      let policySnapshot = {
        revision: 'policy-1',
        folderTrustEnabled: true,
        ideTrust: undefined,
        trustedFolders: {},
      };
      const getWorkspaceTrustPolicySnapshot = vi.fn(() => policySnapshot);
      workspaceRegistry.advancePolicyRevision(
        workspaceRegistry.primaryEntry,
        policySnapshot.revision,
      );
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspaceRegistry,
        workspaceTrustHotReloadAvailable: true,
        getSessionBridges: () =>
          workspaceRegistry.listManaged().map((runtime) => runtime.bridge),
        getWorkspaceTrustPolicySnapshot,
      });

      const stable = await request(app)
        .get('/workspace/trust?statusVersion=2')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(stable.status).toBe(200);
      expect(stable.body).toMatchObject({
        v: 2,
        workspaceCwd: WS_BOUND,
        effective: { state: 'trusted', trusted: true },
        reconciliation: {
          state: 'stable',
          revision: 'policy-1',
          appliedRevision: 'policy-1',
        },
        requiresDaemonRestartForChanges: false,
      });

      policySnapshot = { ...policySnapshot, revision: 'policy-2' };
      expect(
        workspaceRegistry.beginReplacement(
          workspaceRegistry.primaryEntry,
          policySnapshot.revision,
        ),
      ).toBe(true);
      const applying = await request(app)
        .get('/workspace/trust?statusVersion=2')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(applying.body).toMatchObject({
        v: 2,
        effective: { state: 'unavailable', trusted: null },
        reconciliation: {
          state: 'applying',
          revision: 'policy-2',
          appliedRevision: 'policy-1',
        },
      });

      workspaceRegistry.blockReplacement(
        workspaceRegistry.primaryEntry,
        'runtime build failed',
      );
      const failed = await request(app)
        .get('/workspace/trust?statusVersion=2')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(failed.body).toMatchObject({
        v: 2,
        effective: { state: 'unavailable', trusted: null },
        reconciliation: {
          state: 'failed',
          revision: 'policy-2',
          appliedRevision: null,
          error: { code: 'runtime_rebuild_failed' },
        },
      });
      expect(getWorkspaceTrustPolicySnapshot).toHaveBeenCalledTimes(3);
    });

    it('falls back to v1 trust status when hot reload is unavailable', async () => {
      const bridge = fakeBridge();
      const getWorkspaceTrustStatus = vi.fn(async () => trustStatus);
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        trusted: true,
        bridge,
      });
      runtime.workspaceService = {
        getWorkspaceTrustStatus,
      } as unknown as DaemonWorkspaceService;
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspaceRegistry: createWorkspaceRegistry([runtime]),
      });

      const response = await request(app)
        .get('/workspace/trust?statusVersion=2')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(trustStatus);
      expect(getWorkspaceTrustStatus).toHaveBeenCalledOnce();
    });

    it('POST /workspace/trust/request requires strict mutation permission', async () => {
      const requestWorkspaceTrustChange = vi.fn();
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus: vi.fn(async () => trustStatus),
          requestWorkspaceTrustChange,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await request(app)
        .post('/workspace/trust/request')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ desiredState: 'untrusted' });

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(requestWorkspaceTrustChange).not.toHaveBeenCalled();
    });

    it('publishes trust_change_requested on trusted loopback without a token', async () => {
      const atomicWriteSpy = vi.spyOn(
        coreAtomicFileWrite,
        'atomicWriteFileSync',
      );
      const requestWorkspaceTrustChange = vi.fn(async () => ({
        accepted: true,
        desiredState: 'untrusted' as const,
        requiresOperatorAction: true,
      }));
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus: vi.fn(async () => trustStatus),
          requestWorkspaceTrustChange,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await request(app)
        .post('/workspace/trust/request')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ desiredState: 'untrusted', reason: 'remote user request' });

      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        accepted: true,
        desiredState: 'untrusted',
        requiresOperatorAction: true,
      });
      expect(requestWorkspaceTrustChange).toHaveBeenCalledWith(
        expect.objectContaining({
          route: 'POST /workspace/trust/request',
          originatorClientId: 'client-1',
          workspaceCwd: WS_BOUND,
        }),
        {
          desiredState: 'untrusted',
          reason: 'remote user request',
        },
      );
      expect(atomicWriteSpy).not.toHaveBeenCalled();
    });

    it('POST /workspace/trust/request returns 409 when folder trust is disabled', async () => {
      const requestWorkspaceTrustChange = vi.fn();
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus: vi.fn(async () => ({
            ...trustStatus,
            folderTrustEnabled: false,
            effective: {
              state: 'trusted' as const,
              source: 'disabled' as const,
            },
            explicitTrustLevel: null,
          })),
          requestWorkspaceTrustChange,
        } as unknown as DaemonWorkspaceService,
      });

      const res = await auth(request(app).post('/workspace/trust/request'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ desiredState: 'trusted' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('folder_trust_disabled');
      expect(requestWorkspaceTrustChange).not.toHaveBeenCalled();
    });

    it('POST /workspace/trust/request rejects invalid desiredState and long reason', async () => {
      const requestWorkspaceTrustChange = vi.fn();
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
        workspace: {
          getWorkspaceTrustStatus: vi.fn(async () => trustStatus),
          requestWorkspaceTrustChange,
        } as unknown as DaemonWorkspaceService,
      });

      const invalid = await auth(request(app).post('/workspace/trust/request'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ desiredState: 'maybe' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_desired_state');

      const overlong = await auth(request(app).post('/workspace/trust/request'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ desiredState: 'trusted', reason: 'x'.repeat(1025) });
      expect(overlong.status).toBe(400);
      expect(overlong.body.code).toBe('invalid_reason');
      expect(requestWorkspaceTrustChange).not.toHaveBeenCalled();
    });

    it('rejects trust changes for managed scratch workspaces', async () => {
      const primaryBridge = fakeBridge();
      const scratchBridge = fakeBridge();
      const requestWorkspaceTrustChange = vi.fn();
      const primary = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: primaryBridge,
      });
      const scratch: WorkspaceRuntime = {
        ...makeWorkspaceRuntimeForTest({
          workspaceId: 'scratch-id',
          workspaceCwd: '/managed-scratch/scratch-project',
          primary: false,
          bridge: scratchBridge,
        }),
        provenance: 'managed-scratch',
        workspaceService: {
          getWorkspaceTrustStatus: vi.fn(async () => trustStatus),
          requestWorkspaceTrustChange,
        } as unknown as DaemonWorkspaceService,
      };
      const app = createServeApp(tokenOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry: createWorkspaceRegistry([primary, scratch]),
      });

      const res = await auth(
        request(app).post('/workspaces/scratch-id/trust/request'),
      ).send({ desiredState: 'untrusted' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('managed_scratch_trust_fixed');
      expect(requestWorkspaceTrustChange).not.toHaveBeenCalled();
    });
  });
});

describe('createServeApp channel webhooks', () => {
  describe('POST /channels/:channelName/webhooks/:source', () => {
    it('isolates webhook configs across workspace sources', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const previousWebhookSecret = process.env['QWEN_SHARED_WEBHOOK_SECRET'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-multi-home-'),
      );
      const primary = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-primary-'),
      );
      const secondary = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-secondary-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        for (const [workspace, channel] of [
          [primary, 'primary-channel'],
          [secondary, 'secondary-channel'],
        ]) {
          const qwenDir = path.join(workspace, '.qwen');
          await fsp.mkdir(qwenDir);
          await fsp.writeFile(
            path.join(qwenDir, 'settings.json'),
            JSON.stringify({
              channels: {
                [channel]: {
                  type: 'dingtalk',
                  webhooks: {
                    sources: {
                      ci: {
                        secretEnv: 'QWEN_SHARED_WEBHOOK_SECRET',
                        targets: {
                          default: {
                            chatId: `${channel}-chat`,
                            senderId: 'webhook:ci',
                          },
                        },
                      },
                    },
                  },
                },
              },
            }),
            'utf8',
          );
        }
        process.env['QWEN_SHARED_WEBHOOK_SECRET'] = 'primary-secret';
        resetHomeEnvBootstrapForTesting();

        const enqueueChannelWebhookTask = vi.fn(async () => ({
          accepted: true as const,
        }));
        const app = createServeApp(
          { ...baseOpts, workspace: primary },
          undefined,
          {
            bridge: fakeBridge(),
            enqueueChannelWebhookTask,
            channelWebhookConfigSources: [
              {
                workspaceCwd: primary,
                channelNames: ['primary-channel'],
                env: { QWEN_SHARED_WEBHOOK_SECRET: 'primary-secret' },
              },
              {
                workspaceCwd: secondary,
                channelNames: ['secondary-channel'],
                env: { QWEN_SHARED_WEBHOOK_SECRET: 'secondary-secret' },
              },
            ],
          },
        );

        const primaryResponse = await request(app)
          .post('/channels/primary-channel/webhooks/ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'primary-secret')
          .send({ eventType: 'ci', targetRef: 'default', title: 'Primary' });
        const secondaryResponse = await request(app)
          .post('/channels/secondary-channel/webhooks/ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secondary-secret')
          .send({ eventType: 'ci', targetRef: 'default', title: 'Secondary' });
        const leakedSecretResponse = await request(app)
          .post('/channels/secondary-channel/webhooks/ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'primary-secret')
          .send({ eventType: 'ci', targetRef: 'default', title: 'Wrong' });

        expect(primaryResponse.status).toBe(202);
        expect(secondaryResponse.status).toBe(202);
        expect(leakedSecretResponse.status).toBe(401);
        expect(enqueueChannelWebhookTask).toHaveBeenNthCalledWith(1, {
          channelName: 'primary-channel',
          source: 'ci',
          eventType: 'ci',
          targetRef: 'default',
          title: 'Primary',
          payload: {},
        });
        expect(enqueueChannelWebhookTask).toHaveBeenNthCalledWith(2, {
          channelName: 'secondary-channel',
          source: 'ci',
          eventType: 'ci',
          targetRef: 'default',
          title: 'Secondary',
          payload: {},
        });
      } finally {
        await Promise.all([
          fsp.rm(tempHome, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }),
          fsp.rm(primary, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }),
          fsp.rm(secondary, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }),
        ]);
        restoreEnv('QWEN_HOME', previousQwenHome);
        restoreEnv('QWEN_SHARED_WEBHOOK_SECRET', previousWebhookSecret);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('refreshes webhook authentication when the manager config version changes', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-runtime-home-'),
      );
      const workspace = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-runtime-workspace-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        await fsp.mkdir(path.join(workspace, '.qwen'));
        await fsp.writeFile(
          path.join(workspace, '.qwen', 'settings.json'),
          JSON.stringify({
            channels: {
              old: {
                type: 'dingtalk',
                webhooks: {
                  sources: {
                    ci: {
                      secret: 'old-secret',
                      targets: {
                        default: { chatId: 'old-chat', senderId: 'ci' },
                      },
                    },
                  },
                },
              },
              next: {
                type: 'dingtalk',
                webhooks: {
                  sources: {
                    ci: {
                      secret: 'next-secret',
                      targets: {
                        default: { chatId: 'next-chat', senderId: 'ci' },
                      },
                    },
                  },
                },
              },
            },
          }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();
        let version = 1;
        let names = ['old'];
        let failSources = false;
        let refreshWebhookConfigs: (() => void) | undefined;
        const enqueueChannelWebhookTask = vi.fn(async () => ({
          accepted: true as const,
        }));
        const app = createServeApp({ ...baseOpts, workspace }, undefined, {
          bridge: fakeBridge(),
          enqueueChannelWebhookTask,
          getChannelWebhookConfigVersion: () => version,
          getChannelWebhookConfigSources: () => {
            if (failSources) throw new Error('settings busy');
            return names.length > 0
              ? [{ workspaceCwd: workspace, channelNames: names }]
              : [];
          },
          registerChannelWebhookConfigRefresh: (refresh) => {
            refreshWebhookConfigs = refresh;
          },
        });
        const send = (channel: string, secret: string) =>
          request(app)
            .post(`/channels/${channel}/webhooks/ci`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .set('x-qwen-webhook-secret', secret)
            .send({ eventType: 'ci', targetRef: 'default', title: 'Build' });

        expect((await send('old', 'old-secret')).status).toBe(202);

        failSources = true;
        version += 1;
        expect((await send('old', 'old-secret')).status).toBe(401);
        failSources = false;
        expect((await send('old', 'old-secret')).status).toBe(202);

        names = ['next'];
        version += 1;
        refreshWebhookConfigs!();
        names = ['old'];
        expect((await send('old', 'old-secret')).status).toBe(401);
        expect((await send('next', 'next-secret')).status).toBe(202);

        names = [];
        version += 1;
        refreshWebhookConfigs!();
        expect((await send('next', 'next-secret')).status).toBe(401);
      } finally {
        await Promise.all([
          fsp.rm(tempHome, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }),
          fsp.rm(workspace, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }),
        ]);
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('is only mounted when enqueueChannelWebhookTask is available', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-'),
      );
      const workspace = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-workspace-'),
      );
      try {
        process.env['QWEN_HOME'] = tempHome;
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            channels: {
              'dingtalk-main': {
                type: 'dingtalk',
                webhooks: {
                  sources: {
                    'github-ci': {
                      secret: 'secret-value',
                      targets: {
                        default: {
                          chatId: 'group-1',
                          senderId: 'webhook:github-ci',
                          isGroup: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();

        const withoutEnqueue = createServeApp(
          { ...baseOpts, workspace },
          undefined,
          { bridge: fakeBridge() },
        );
        const notMounted = await request(withoutEnqueue)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });
        expect(notMounted.status).toBe(404);

        const enqueueChannelWebhookTask = vi.fn(async () => ({
          accepted: true as const,
        }));
        const withEnqueue = createServeApp(
          { ...baseOpts, workspace },
          undefined,
          {
            bridge: fakeBridge(),
            enqueueChannelWebhookTask,
          },
        );
        const mounted = await request(withEnqueue)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });

        expect(mounted.status).toBe(202);
        expect(mounted.body).toEqual({ accepted: true });
        expect(enqueueChannelWebhookTask).toHaveBeenCalledWith({
          channelName: 'dingtalk-main',
          source: 'github-ci',
          eventType: 'ci_failed',
          targetRef: 'default',
          title: 'CI failed',
          payload: {},
        });

        const withBearerAuth = createServeApp(
          { ...baseOpts, workspace, token: 'secret' },
          undefined,
          {
            bridge: fakeBridge(),
            enqueueChannelWebhookTask,
          },
        );
        const webhookSecretOnly = await request(withBearerAuth)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });
        expect(webhookSecretOnly.status).toBe(202);

        const invalidSecretMalformedJson = await request(withBearerAuth)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Content-Type', 'application/json')
          .set('x-qwen-webhook-secret', 'wrong')
          .send('{');
        expect(invalidSecretMalformedJson.status).toBe(401);

        const withBothSecrets = await request(withBearerAuth)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });
        expect(withBothSecrets.status).toBe(202);

        const withCors = createServeApp(
          {
            ...baseOpts,
            workspace,
            token: 'secret',
            allowOrigins: ['https://hooks.example'],
          },
          undefined,
          {
            bridge: fakeBridge(),
            enqueueChannelWebhookTask,
          },
        );
        const preflight = await request(withCors)
          .options('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Origin', 'https://hooks.example')
          .set('Access-Control-Request-Method', 'POST')
          .set(
            'Access-Control-Request-Headers',
            'X-Qwen-Webhook-Secret, Content-Type',
          );
        expect(preflight.status).toBe(204);
        expect(preflight.headers['access-control-allow-headers']).not.toContain(
          'X-Qwen-Webhook-Secret',
        );

        const rateLimited = createServeApp(
          {
            ...baseOpts,
            workspace,
            rateLimit: true,
            rateLimitMutation: 1,
            rateLimitWindowMs: 60_000,
          },
          undefined,
          {
            bridge: fakeBridge(),
            enqueueChannelWebhookTask,
          },
        );
        const firstWebhook = await request(rateLimited)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });
        expect(firstWebhook.status).toBe(202);
        const secondWebhook = await request(rateLimited)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'rotated-client')
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });
        expect(secondWebhook.status).toBe(429);
      } finally {
        await fsp.rm(tempHome, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        await fsp.rm(workspace, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('skips malformed webhook config instead of crashing the server', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-bad-'),
      );
      const workspace = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-workspace-'),
      );
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((() => true) as typeof process.stderr.write);
      try {
        process.env['QWEN_HOME'] = tempHome;
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            channels: {
              'dingtalk-main': {
                type: 'dingtalk',
                webhooks: 'invalid',
              },
            },
          }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();

        const enqueueChannelWebhookTask = vi.fn(async () => ({
          accepted: true as const,
        }));
        const app = createServeApp({ ...baseOpts, workspace }, undefined, {
          bridge: fakeBridge(),
          enqueueChannelWebhookTask,
        });
        const res = await request(app)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });

        expect(res.status).toBe(401);
        expect(enqueueChannelWebhookTask).not.toHaveBeenCalled();
        expect(
          stderrSpy.mock.calls.some(([chunk]) =>
            String(chunk).includes(
              'Skipping malformed webhook config for channel "dingtalk-main"',
            ),
          ),
        ).toBe(true);
      } finally {
        stderrSpy.mockRestore();
        await fsp.rm(tempHome, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        await fsp.rm(workspace, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('keeps valid webhook sources when a sibling source is malformed', async () => {
      expectFixtureIntervalsReleased();
      const previousQwenHome = process.env['QWEN_HOME'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-bad-source-'),
      );
      const workspace = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-channel-webhooks-workspace-'),
      );
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((() => true) as typeof process.stderr.write);
      try {
        process.env['QWEN_HOME'] = tempHome;
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({
            channels: {
              'dingtalk-main': {
                type: 'dingtalk',
                webhooks: {
                  sources: {
                    'github-ci': {
                      secret: 'secret-value',
                      targets: {
                        default: {
                          chatId: 'group-1',
                          senderId: 'webhook:github-ci',
                        },
                      },
                    },
                    jenkins: {
                      secretEnv: 'QWEN_MISSING_WEBHOOK_SECRET',
                      targets: {
                        default: {
                          chatId: 'group-1',
                          senderId: 'webhook:jenkins',
                        },
                      },
                    },
                  },
                },
              },
            },
          }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();

        const enqueueChannelWebhookTask = vi.fn(async () => ({
          accepted: true as const,
        }));
        const app = createServeApp({ ...baseOpts, workspace }, undefined, {
          bridge: fakeBridge(),
          enqueueChannelWebhookTask,
        });
        const res = await request(app)
          .post('/channels/dingtalk-main/webhooks/github-ci')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('x-qwen-webhook-secret', 'secret-value')
          .send({
            eventType: 'ci_failed',
            targetRef: 'default',
            title: 'CI failed',
          });

        expect(res.status).toBe(202);
        expect(enqueueChannelWebhookTask).toHaveBeenCalledTimes(1);
        expect(
          stderrSpy.mock.calls.some(([chunk]) =>
            String(chunk).includes(
              'Skipping malformed webhook source "jenkins" for channel "dingtalk-main"',
            ),
          ),
        ).toBe(true);
      } finally {
        stderrSpy.mockRestore();
        await fsp.rm(tempHome, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        await fsp.rm(workspace, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
      }
    });
  });
});
