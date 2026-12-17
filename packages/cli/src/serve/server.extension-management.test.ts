/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import {
  ExtensionManager,
  ExtensionUpdateState,
  type Extension,
  type ExtensionInstallMetadata,
} from '@qwen-code/qwen-code-core';
import * as qwenCore from '@qwen-code/qwen-code-core';
import { type ServeOptions } from './types.js';
import {
  testExtension,
  mockExtensionManagerMethods,
} from './__tests__/server-extension-fixture.js';

describe('createServeApp', () => {
  describe('read-only status routes', () => {
    it.each(['some-package', 'some-package@beta', '@scope/ext:plugin'])(
      'installs npm source %s with a registry override',
      async (source) => {
        let installMetadata: ExtensionInstallMetadata | undefined;
        const restore = mockExtensionManagerMethods({
          async prepareExtensionInstall(options) {
            installMetadata = options.installMetadata;
            return testExtension('npm-extension');
          },
        });
        try {
          const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
          const bridge = fakeBridge({ knownClientIds: ['client-1'] });
          const app = createServeApp(
            { ...tokenOpts, workspace: WS_BOUND },
            undefined,
            { bridge },
          );
          const res = await request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({
              source,
              registry: 'https://registry.npmjs.org',
              consent: true,
            });
          expect(res.status).toBe(202);
          await vi.waitFor(() => {
            expect(bridge.extensionEvents.at(-1)).toMatchObject({
              status: 'installed',
              name: 'npm-extension',
            });
          });
          expect(installMetadata).toMatchObject({
            source: source.split(':')[0],
            type: 'npm',
            registryUrl: 'https://registry.npmjs.org',
            ...(source.endsWith(':plugin') ? { pluginName: 'plugin' } : {}),
          });
        } finally {
          restore();
        }
      },
    );

    it.each([
      '@scope/ext',
      'some-package',
      'some-package@beta',
      '@scope/ext:plugin',
    ])('rejects npm source %s with ref before queuing', async (source) => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ source, ref: 'v1', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        '--ref is not applicable for npm extensions.',
      );
      expect(bridge.extensionEvents).toEqual([]);
    });

    it('rejects registry use for non-npm extension installs before queuing', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          source: 'https://example.com/repo',
          registry: 'https://registry.example.com',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        '--registry is only applicable for npm extensions.',
      );
      expect(bridge.extensionEvents).toEqual([]);
    });

    it('rejects non-https npm registries', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          source: '@scope/ext',
          registry: 'http://registry.example.com',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`registry` must use https');
    });

    it('rejects invalid npm registry URLs', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          source: '@scope/ext',
          registry: 'not a url',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`registry` must be a valid URL');
    });

    it('rejects npm registries on blocked networks', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          source: '@scope/ext',
          registry: 'https://169.254.169.254',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`registry` host is not allowed');
    });

    it('rejects npm registries with credentials', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          source: '@scope/ext',
          registry: 'https://user:pass@registry.example.com',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`registry` must not include credentials');
    });

    it('returns extension update states from check-updates', async () => {
      const restore = mockExtensionManagerMethods({
        checkForAllExtensionUpdates: async (cb) => {
          cb('test-ext', ExtensionUpdateState.UP_TO_DATE);
          cb('other-ext', ExtensionUpdateState.NOT_UPDATABLE);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/check-updates')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({});

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          states: {
            'test-ext': ExtensionUpdateState.UP_TO_DATE,
            'other-ext': ExtensionUpdateState.NOT_UPDATABLE,
          },
        });
      } finally {
        restore();
      }
    });

    it('shares the two preparation slots with check-updates', async () => {
      const releases: Array<() => void> = [];
      const calls: string[] = [];
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async () => {
          const index = releases.length + 1;
          calls.push(`install-${index}:start`);
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          calls.push(`install-${index}:end`);
          return testExtension(`installed-ext-${index}`);
        },
        checkForAllExtensionUpdates: async (cb, _signal, schedule) => {
          await schedule!(async () => {
            calls.push('check-updates');
            cb('test-ext', ExtensionUpdateState.UP_TO_DATE);
          });
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        for (const name of ['first', 'second']) {
          await request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({
              source: `https://example.com/${name}`,
              consent: true,
            });
        }
        await vi.waitFor(() => {
          expect(calls).toEqual(['install-1:start', 'install-2:start']);
        });

        const checkUpdates = request(app)
          .post('/workspace/extensions/check-updates')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({})
          .then((response) => response);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls).toEqual(['install-1:start', 'install-2:start']);

        releases[0]?.();
        await vi.waitFor(() => expect(calls).toContain('check-updates'));
        const res = await checkUpdates;
        expect(res.status).toBe(200);
        expect(calls).toEqual([
          'install-1:start',
          'install-2:start',
          'install-1:end',
          'check-updates',
        ]);
        releases[1]?.();
        await vi.waitFor(() =>
          expect(bridge.extensionEvents).toEqual([
            expect.objectContaining({ status: 'installed' }),
            expect.objectContaining({ status: 'installed' }),
          ]),
        );
      } finally {
        releases.forEach((release) => release());
        restore();
      }
    });

    it('validates extension enable scope', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/test-ext/enable')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ scope: 'team' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        '`scope` must be either "user" or "workspace"',
      );
    });

    it('commits extension enable and disable without refreshing sessions', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const enable = await request(app)
          .post('/workspace/extensions/TEST-EXT/enable')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ scope: 'workspace' });
        expect(enable.status).toBe(202);

        const disable = await request(app)
          .post('/workspace/extensions/TEST-EXT/disable')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ scope: 'user' });
        expect(disable.status).toBe(202);

        await vi.waitFor(async () => {
          const enableOperation = await request(app)
            .get(`/workspace/extensions/operations/${enable.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          const disableOperation = await request(app)
            .get(`/workspace/extensions/operations/${disable.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(enableOperation.body).toMatchObject({
            status: 'succeeded',
            result: { status: 'enabled', name: 'test-ext' },
          });
          expect(disableOperation.body).toMatchObject({
            status: 'succeeded',
            result: { status: 'disabled', name: 'test-ext' },
          });
        });
        expect(bridge.extensionEvents).toEqual([]);
        expect(
          vi.mocked(ExtensionManager.prototype.enableExtension),
        ).toHaveBeenCalledWith(
          'test-ext',
          expect.anything(),
          WS_BOUND,
          expect.any(Function),
        );
        expect(
          vi.mocked(ExtensionManager.prototype.disableExtension),
        ).toHaveBeenCalledWith(
          'test-ext',
          expect.anything(),
          WS_BOUND,
          expect.any(Function),
        );
      } finally {
        restore();
      }
    });

    it('queues extension enable and disable without a workspace client id', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const enable = await request(app)
          .post('/workspace/extensions/TEST-EXT/enable')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ scope: 'workspace' });
        expect(enable.status).toBe(202);

        const disable = await request(app)
          .post('/workspace/extensions/TEST-EXT/disable')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ scope: 'user' });
        expect(disable.status).toBe(202);

        await vi.waitFor(() => {
          expect(
            vi.mocked(ExtensionManager.prototype.enableExtension),
          ).toHaveBeenCalledWith(
            'test-ext',
            expect.anything(),
            WS_BOUND,
            expect.any(Function),
          );
          expect(
            vi.mocked(ExtensionManager.prototype.disableExtension),
          ).toHaveBeenCalledWith(
            'test-ext',
            expect.anything(),
            WS_BOUND,
            expect.any(Function),
          );
        });
      } finally {
        restore();
      }
    });

    it('refreshes extensions for all sessions on request', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/refresh')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ refreshed: 1, failed: 0 });
      expect(bridge.extensionEvents.at(-1)).toMatchObject({
        refreshed: 1,
        failed: 0,
      });
    });

    it('does not block manual refresh behind preparation', async () => {
      let releaseInstall: (() => void) | undefined;
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async () => {
          await new Promise<void>((resolve) => {
            releaseInstall = resolve;
          });
          return testExtension('installed-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({
            source: 'https://example.com/installed-ext',
            consent: true,
          });
        await vi.waitFor(() => {
          expect(
            vi.mocked(ExtensionManager.prototype.prepareExtensionInstall),
          ).toHaveBeenCalled();
        });

        const refresh = request(app)
          .post('/workspace/extensions/refresh')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({})
          .then((response) => response);
        const res = await refresh;
        expect(res.status).toBe(200);
        expect(bridge.extensionEvents).toEqual([
          expect.objectContaining({ refreshed: 1, failed: 0 }),
        ]);

        releaseInstall?.();
        await vi.waitFor(() => {
          expect(bridge.extensionEvents).toEqual([
            expect.objectContaining({ refreshed: 1, failed: 0 }),
            expect.objectContaining({ status: 'installed' }),
          ]);
        });
      } finally {
        releaseInstall?.();
        restore();
      }
    });

    it('serializes manual refresh behind an extension commit', async () => {
      let releaseEnable: (() => void) | undefined;
      const restore = mockExtensionManagerMethods({
        enableExtension: async () => {
          await new Promise<void>((resolve) => {
            releaseEnable = resolve;
          });
          return { generation: 1 };
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const enable = await request(app)
          .post('/workspace/extensions/test-ext/enable')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ scope: 'workspace' });
        expect(enable.status).toBe(202);
        await vi.waitFor(() => {
          expect(
            vi.mocked(ExtensionManager.prototype.enableExtension),
          ).toHaveBeenCalled();
        });

        const refreshRequest = request(app)
          .post('/workspace/extensions/refresh')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});
        const requestStarted = new Promise<void>((resolve) => {
          refreshRequest.on('request', () => resolve());
        });
        const refresh = refreshRequest.then((response) => response);
        await requestStarted;
        const state = await Promise.race([
          refresh.then(() => 'settled'),
          new Promise<'pending'>((resolve) =>
            setTimeout(() => resolve('pending'), 50),
          ),
        ]);
        expect(state).toBe('pending');

        releaseEnable?.();
        const res = await refresh;
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ refreshed: 1, failed: 0 });
      } finally {
        releaseEnable?.();
        restore();
      }
    });

    it('rejects extension update from an unknown workspace client id', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/test-ext/update')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-2')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });

    it('queues extension update when an update is available', async () => {
      const restore = mockExtensionManagerMethods();
      const checkForExtensionUpdate = vi
        .spyOn(qwenCore, 'checkForExtensionUpdate')
        .mockResolvedValue(ExtensionUpdateState.UPDATE_AVAILABLE);
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/test-ext/update')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({});

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'updated',
            name: 'test-ext',
            version: '1.2.4',
            refreshed: 1,
            failed: 0,
          });
        });
        expect(checkForExtensionUpdate).toHaveBeenCalledTimes(1);
        expect(
          vi.mocked(ExtensionManager.prototype.checkForAllExtensionUpdates),
        ).not.toHaveBeenCalled();
      } finally {
        checkForExtensionUpdate.mockRestore();
        restore();
      }
    });

    it('accepts a setting interaction while updating', async () => {
      let submittedSetting: string | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionUpdate(extension) {
          const manager = this as unknown as {
            requestSetting?: (setting: {
              name: string;
              description: string;
              envVar: string;
              sensitive?: boolean;
            }) => Promise<string>;
          };
          submittedSetting = await manager.requestSetting?.({
            name: 'Updated API key',
            description: 'API key required by the new version',
            envVar: 'UPDATED_API_KEY',
            sensitive: true,
          });
          return {
            ...extension,
            config: { ...extension.config, version: '1.2.4' },
            version: '1.2.4',
          } as Extension;
        },
      });
      const checkForExtensionUpdate = vi
        .spyOn(qwenCore, 'checkForExtensionUpdate')
        .mockResolvedValue(ExtensionUpdateState.UPDATE_AVAILABLE);
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const update = await request(app)
          .post('/workspace/extensions/test-ext/update')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});
        expect(update.status).toBe(202);

        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                update.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            operation: 'update',
            status: 'waiting_for_input',
            interaction: {
              kind: 'setting',
              setting: { name: 'Updated API key', sensitive: true },
            },
          });
          interactionId = poll.body.interaction.id as string;
        });

        const answer = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              update.body.operationId as string,
            )}/interactions/${encodeURIComponent(interactionId)}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ value: 'updated-secret' });
        expect(answer.status).toBe(200);

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                update.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            operation: 'update',
            status: 'succeeded',
            result: { status: 'updated', name: 'test-ext' },
          });
        });
        expect(submittedSetting).toBe('updated-secret');
      } finally {
        checkForExtensionUpdate.mockRestore();
        restore();
      }
    });

    it('broadcasts failed extension update when the extension is missing', async () => {
      const restore = mockExtensionManagerMethods({
        getLoadedExtensions: () => [],
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/missing-ext/update')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            name: 'missing-ext',
            refreshed: 0,
            failed: 0,
            error: 'Extension "missing-ext" not found',
          });
        });
      } finally {
        restore();
      }
    });

    it('broadcasts failed extension update when no update is available', async () => {
      const restore = mockExtensionManagerMethods();
      const checkForExtensionUpdate = vi
        .spyOn(qwenCore, 'checkForExtensionUpdate')
        .mockResolvedValue(ExtensionUpdateState.UP_TO_DATE);
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/test-ext/update')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            name: 'test-ext',
            error: 'Extension "test-ext" has no update',
          });
        });
      } finally {
        checkForExtensionUpdate.mockRestore();
        restore();
      }
    });

    it('broadcasts failed extension update when update check fails', async () => {
      const restore = mockExtensionManagerMethods();
      const checkForExtensionUpdate = vi
        .spyOn(qwenCore, 'checkForExtensionUpdate')
        .mockRejectedValue(
          new Error('https://user:token@example.com/check failed'),
        );
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/test-ext/update')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            name: 'test-ext',
            error:
              'Update check failed for extension "test-ext": https://***REDACTED***@example.com/check failed',
          });
        });
      } finally {
        checkForExtensionUpdate.mockRestore();
        restore();
      }
    });

    it('queues extension uninstall without a workspace client id', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .delete('/workspace/extensions/test-ext')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'uninstalled',
            name: 'test-ext',
          });
        });
      } finally {
        restore();
      }
    });

    it('queues extension uninstall mutations', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .delete('/workspace/extensions/TEST-EXT')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'uninstalled',
            name: 'test-ext',
            refreshed: 1,
            failed: 0,
          });
        });
        expect(
          vi.mocked(ExtensionManager.prototype.uninstallExtension),
        ).toHaveBeenCalledWith(
          'test-ext',
          false,
          WS_BOUND,
          expect.any(Function),
        );
      } finally {
        restore();
      }
    });

    it('queues extension uninstall mutations by source URL', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .delete('/workspace/extensions/https%3A%2F%2Fexample.com%2Ftest-ext')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'uninstalled',
            name: 'test-ext',
            refreshed: 1,
            failed: 0,
          });
        });
        expect(
          vi.mocked(ExtensionManager.prototype.uninstallExtension),
        ).toHaveBeenCalledWith(
          'test-ext',
          false,
          WS_BOUND,
          expect.any(Function),
        );
      } finally {
        restore();
      }
    });

    it('does not treat plain extension names as install source lookups', async () => {
      const restore = mockExtensionManagerMethods({
        getLoadedExtensions: () => [
          {
            ...testExtension('source-only'),
            installMetadata: { source: 'plain-name' },
          },
        ],
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .delete('/workspace/extensions/plain-name')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            name: 'plain-name',
            error: 'Extension "plain-name" not found',
          });
        });
        expect(
          vi.mocked(ExtensionManager.prototype.uninstallExtension),
        ).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });

    it('does not throw when source lookup sees extensions without install metadata', async () => {
      const restore = mockExtensionManagerMethods({
        getLoadedExtensions: () => [
          {
            ...testExtension('no-metadata'),
            installMetadata: undefined,
          },
        ],
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .delete('/workspace/extensions/https%3A%2F%2Fexample.com%2Fmissing')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            name: 'https://example.com/missing',
            error: 'Extension "https://example.com/missing" not found',
          });
        });
      } finally {
        restore();
      }
    });
  });
});
