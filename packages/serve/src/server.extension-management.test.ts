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
  expectFixtureIntervalsReleased,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as extensionGithub from '@qwen-code/qwen-code-core/extension/github.js';
import {
  ExtensionManager,
  ExtensionUpdateState,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import type {
  Extension,
  ExtensionInstallMetadata,
  PrepareExtensionInstallOptions,
} from '@qwen-code/qwen-code-core';
import type { ServeOptions } from './types.js';
import {
  testExtension,
  mockExtensionManagerMethods,
} from './__tests__/server-extension-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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
        .spyOn(extensionGithub, 'checkForExtensionUpdate')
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
        .spyOn(extensionGithub, 'checkForExtensionUpdate')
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
        .spyOn(extensionGithub, 'checkForExtensionUpdate')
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
        .spyOn(extensionGithub, 'checkForExtensionUpdate')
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

describe('createServeApp extension operation states', () => {
  describe('read-only status routes', () => {
    it('reports queued and running extension operation states', async () => {
      let releaseInstall: (() => void) | undefined;
      const installBlocker = new Promise<void>((resolve) => {
        releaseInstall = resolve;
      });
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async () => {
          await installBlocker;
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

        const first = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/first-ext', consent: true });
        expect(first.status).toBe(202);

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                first.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('running');
        });

        const second = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/second-ext', consent: true });
        expect(second.status).toBe(202);

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                second.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('running');
        });

        const third = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/third-ext', consent: true });
        expect(third.status).toBe(202);

        const queued = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              third.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(queued.status).toBe(200);
        expect(queued.body).toMatchObject({
          operationId: third.body.operationId,
          operation: 'install',
          status: 'queued',
          source: 'https://example.com/third-ext',
        });

        const active = await request(app)
          .get('/workspace/extensions/operations')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(active.status).toBe(200);
        expect(
          active.body.operations.map(
            (operation: { operationId: string; status: string }) => ({
              operationId: operation.operationId,
              status: operation.status,
            }),
          ),
        ).toEqual([
          { operationId: first.body.operationId, status: 'running' },
          { operationId: second.body.operationId, status: 'running' },
          { operationId: third.body.operationId, status: 'queued' },
        ]);

        releaseInstall!();
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.length).toBeGreaterThanOrEqual(3);
        });
        const activeAfterCompletion = await request(app)
          .get('/workspace/extensions/operations')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(activeAfterCompletion.status).toBe(200);
        expect(activeAfterCompletion.body.operations).toEqual([]);
      } finally {
        releaseInstall?.();
        restore();
      }
    });

    it('commits in preparation completion order', async () => {
      let releaseFirst: (() => void) | undefined;
      let firstStarted = false;
      const commits: string[] = [];
      let generation = 0;
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async ({ installMetadata }) => {
          const name = installMetadata.source.endsWith('/first-ext')
            ? 'first-ext'
            : 'second-ext';
          if (name === 'first-ext') {
            firstStarted = true;
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return testExtension(name);
        },
        commitPreparedExtension: async (prepared) => {
          commits.push(prepared.identity.name);
          return {
            identity: prepared.identity,
            version: prepared.version,
            generation: ++generation,
          };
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
          .send({ source: 'https://example.com/first-ext', consent: true });
        await vi.waitFor(() => expect(firstStarted).toBe(true));

        await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/second-ext', consent: true });
        await vi.waitFor(() => expect(commits).toEqual(['second-ext']));

        releaseFirst?.();
        await vi.waitFor(() =>
          expect(commits).toEqual(['second-ext', 'first-ext']),
        );
        await vi.waitFor(() => expect(bridge.extensionEvents).toHaveLength(2));
      } finally {
        releaseFirst?.();
        restore();
      }
    });

    it('maps coded commit warnings to the legacy refresh-error status', async () => {
      const restore = mockExtensionManagerMethods({
        commitPreparedExtension: async (prepared) => ({
          identity: prepared.identity,
          version: prepared.version,
          generation: 3,
          warnings: [
            {
              code: 'extension_temp_cleanup_failed',
              error: 'cleanup denied',
            },
          ],
        }),
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge({ knownClientIds: ['client-1'] }) },
        );
        const started = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/warning-ext', consent: true });

        await vi.waitFor(async () => {
          const operation = await request(app)
            .get(`/workspace/extensions/operations/${started.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(operation.body).toMatchObject({
            status: 'succeeded_with_refresh_error',
            result: { error: 'cleanup denied' },
            warnings: [
              {
                code: 'extension_temp_cleanup_failed',
                error: 'cleanup denied',
              },
            ],
          });
        });
      } finally {
        restore();
      }
    });

    it('maps resultless committed warnings to a legacy top-level error', async () => {
      const restore = mockExtensionManagerMethods({
        commitPreparedExtension: async (prepared) => ({
          identity: prepared.identity,
          version: prepared.version,
          generation: 3,
        }),
        disposePreparedExtension: async () => {
          throw new Error('cleanup exploded');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge({ knownClientIds: ['client-1'] }) },
        );
        const started = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/warning-ext', consent: true });

        await vi.waitFor(async () => {
          const operation = await request(app)
            .get(`/workspace/extensions/operations/${started.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(operation.body).toMatchObject({
            status: 'succeeded_with_refresh_error',
            error:
              'Commit succeeded but post-commit work failed: cleanup exploded',
          });
          expect(operation.body).not.toHaveProperty('result');
        });
      } finally {
        restore();
      }
    });

    it('evicts the oldest terminal extension operations', async () => {
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          return testExtension('installed-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const maxExtensionOperationHistory = 3;
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge, maxExtensionOperationHistory },
        );
        const operationIds: string[] = [];

        for (let i = 0; i <= maxExtensionOperationHistory; i += 1) {
          const res = await request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({
              source: `https://example.com/installed-ext-${i}`,
              consent: true,
            });
          expect(res.status).toBe(202);
          operationIds.push(res.body.operationId as string);
          await vi.waitFor(async () => {
            const poll = await request(app)
              .get(
                `/workspace/extensions/operations/${encodeURIComponent(
                  res.body.operationId as string,
                )}`,
              )
              .set('Host', `127.0.0.1:${tokenOpts.port}`)
              .set('Authorization', 'Bearer secret');
            expect(poll.body.status).toBe('succeeded');
          });
        }

        const evicted = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              operationIds[0]!,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(evicted.status).toBe(404);

        const retained = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              operationIds.at(-1)!,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(retained.status).toBe(200);
        expect(retained.body.status).toBe('succeeded');
      } finally {
        restore();
      }
    }, 15_000);

    it('preserves a waiting operation while evicting terminal history', async () => {
      let installCount = 0;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 3) {
            const manager = this as unknown as {
              requestSetting?: (setting: {
                name: string;
                description: string;
                envVar: string;
              }) => Promise<string>;
            };
            await manager.requestSetting?.({
              name: 'API key',
              description: 'Enter an API key',
              envVar: 'API_KEY',
            });
          }
          return testExtension(`installed-${installCount}`);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge(), maxExtensionOperationHistory: 1 },
        );
        const install = async (index: number) => {
          const response = await request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .send({
              source: `https://example.com/extension-${index}`,
              consent: true,
            });
          return response.body.operationId as string;
        };
        const firstId = await install(1);
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${firstId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('succeeded');
        });
        const secondId = await install(2);
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${secondId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('succeeded');
        });
        const waitingId = await install(3);
        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${waitingId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('waiting_for_input');
          interactionId = poll.body.interaction.id as string;
        });

        const evicted = await request(app)
          .get(`/workspace/extensions/operations/${firstId}`)
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(evicted.status).toBe(404);
        const retained = await request(app)
          .get(`/workspace/extensions/operations/${waitingId}`)
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(retained.body.status).toBe('waiting_for_input');

        await request(app)
          .post(
            `/workspace/extensions/operations/${waitingId}/interactions/${interactionId}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ cancelled: true });
      } finally {
        restore();
      }
    });

    it('returns 404 for unknown extension operation ids', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/workspace/extensions/operations/missing-operation')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        code: 'extension_operation_not_found',
      });
    });

    it('broadcasts a failed extension install with redacted error details', async () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async () => {
          throw new Error(
            'https://user:\n\tsecret@example.com/private-ext failed',
          );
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
            source: 'https://example.com/private-ext',
            consent: true,
          });

        expect(res.status).toBe(202);
        expect(res.body.operationId).toEqual(expect.any(String));
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            source: 'https://example.com/private-ext',
            refreshed: 0,
            failed: 0,
            error: 'https://***REDACTED***@example.com/private-ext failed',
          });
        });
        expect(bridge.extensionEvents.at(-1)?.error).not.toContain('secret');

        const poll = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(poll.status).toBe(200);
        expect(poll.body).toMatchObject({
          operationId: res.body.operationId,
          operation: 'install',
          status: 'failed',
          source: 'https://example.com/private-ext',
          error: 'https://***REDACTED***@example.com/private-ext failed',
        });
        expect(poll.body.error).not.toContain('secret');
        const logged = stderr.mock.calls
          .map(([chunk]) => String(chunk))
          .join('');
        expect(logged).toContain(
          'https://***REDACTED***@example.com/private-ext failed',
        );
        expect(logged).not.toContain('secret');
      } finally {
        stderr.mockRestore();
        restore();
      }
    });

    it('does not report a successful extension install as failed when session refresh fails', async () => {
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          return testExtension('installed-ext');
        },
        async commitPreparedExtension(prepared) {
          return {
            identity: prepared.identity,
            version: prepared.version,
            generation: 3,
            warnings: [
              {
                code: 'extension_temp_cleanup_failed',
                error: 'cleanup denied',
              },
            ],
          };
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const refreshError = 'x'.repeat(600);
        bridge.refreshExtensionsForAllSessions = async () => {
          throw new Error(refreshError);
        };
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
            source: 'https://example.com/installed-ext',
            consent: true,
          });

        expect(res.status).toBe(202);
        expect(res.body.operationId).toEqual(expect.any(String));
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: 'https://example.com/installed-ext',
            name: 'installed-ext',
            refreshed: 0,
            failed: 1,
            error: refreshError.slice(0, 500),
          });
        });

        const poll = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(poll.status).toBe(200);
        expect(poll.body).toMatchObject({
          operationId: res.body.operationId,
          operation: 'install',
          status: 'succeeded_with_refresh_error',
          result: {
            status: 'installed',
            refreshed: 0,
            failed: 1,
            error: refreshError.slice(0, 500),
          },
          warnings: expect.arrayContaining([
            expect.objectContaining({ error: refreshError.slice(0, 500) }),
          ]),
        });
      } finally {
        restore();
      }
    });

    it('rejects extension mutations when the operation queue is full', async () => {
      expectFixtureIntervalsReleased();
      let releaseInstall: (() => void) | undefined;
      const installBlocker = new Promise<void>((resolve) => {
        releaseInstall = resolve;
      });
      const restore = mockExtensionManagerMethods({
        prepareExtensionInstall: async () => {
          await installBlocker;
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

        const install = () =>
          request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({
              source: 'https://example.com/installed-ext',
              consent: true,
            });

        const accepted = await Promise.all(
          Array.from({ length: 10 }, () => install()),
        );
        const rejected = await install();
        const [checkUpdatesResponse, refresh] = await Promise.all([
          request(app)
            .post('/workspace/extensions/check-updates')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({}),
          request(app)
            .post('/workspace/extensions/refresh')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({}),
        ]);
        releaseInstall?.();

        expect(accepted.every((res) => res.status === 202)).toBe(true);
        expect(rejected.status).toBe(429);
        expect(rejected.body).toMatchObject({
          code: 'extension_queue_full',
        });
        expect(checkUpdatesResponse.status).toBe(429);
        expect(checkUpdatesResponse.body).toMatchObject({
          code: 'extension_queue_full',
        });
        expect(refresh.status).toBe(429);
        expect(refresh.body).toMatchObject({
          code: 'extension_queue_full',
        });
        await vi.waitFor(() => {
          expect(
            bridge.extensionEvents.filter(
              (event) => event.status === 'installed',
            ),
          ).toHaveLength(10);
        });
      } finally {
        releaseInstall?.();
        restore();
      }
    });

    it('requires explicit consent for extension install', async () => {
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
        .send({ source: 'owner/repo' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        'Extension installation requires explicit consent',
      );
    });

    it('rejects an empty extension install ref', async () => {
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
        .send({ source: 'owner/repo', ref: '', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`ref` must be a string');
    });

    it('validates extension install option types', async () => {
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
        .send({ source: 'owner/repo', ref: 123, consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`ref` must be a string');
    });

    it('queues extension installs from daemon-local paths', async () => {
      const localExtensionDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-local-extension-'),
      );
      let installMetadata: ExtensionInstallMetadata | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall(options) {
          installMetadata = options.installMetadata;
          return testExtension('local-extension');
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
          .send({ source: localExtensionDir, consent: true });

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: localExtensionDir,
            name: 'local-extension',
          });
        });
        expect(installMetadata).toMatchObject({
          source: localExtensionDir,
          type: 'local',
        });
      } finally {
        restore();
        await fsp.rm(localExtensionDir, { recursive: true, force: true });
      }
    });

    it('rejects relative local extension paths before queuing', async () => {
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
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: '.', consent: true });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(
          'Local extension sources must be absolute daemon-host paths; relative paths are not supported over the daemon endpoint.',
        );
        expect(bridge.extensionEvents).toEqual([]);
      } finally {
        restore();
      }
    });

    it('rejects update options for daemon-local extension paths', async () => {
      const localExtensionDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-local-extension-options-'),
      );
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
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({
            source: localExtensionDir,
            consent: true,
            autoUpdate: true,
          });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(
          '`ref` and `autoUpdate` are not applicable for local extensions.',
        );
        expect(bridge.extensionEvents).toEqual([]);
      } finally {
        restore();
        await fsp.rm(localExtensionDir, { recursive: true, force: true });
      }
    });

    it('rejects refs for daemon-local extension paths', async () => {
      const localExtensionDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-local-extension-ref-'),
      );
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
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: localExtensionDir, consent: true, ref: 'v1' });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(
          '`ref` and `autoUpdate` are not applicable for local extensions.',
        );
        expect(bridge.extensionEvents).toEqual([]);
      } finally {
        restore();
        await fsp.rm(localExtensionDir, { recursive: true, force: true });
      }
    });

    it('rejects unsupported archive URL extension installs', async () => {
      let prepareCalled = false;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          prepareCalled = true;
          return testExtension('archive-extension');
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
            source: 'https://example.com/extension.zip',
            consent: true,
          });

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            error:
              'Only GitHub, Git, npm, and absolute local path extension installs are supported over the daemon endpoint.',
          });
        });
        expect(prepareCalled).toBe(false);
      } finally {
        restore();
      }
    });

    it('does not let an existing local path shadow owner/repo sources', async () => {
      const relativeSource = 'qwen-local-source-shadow/extension';
      const localSource = path.resolve(relativeSource);
      await fsp.mkdir(localSource, { recursive: true });
      let prepareCalled = false;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          prepareCalled = true;
          return testExtension('shadowed-extension');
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
          .send({ source: relativeSource, consent: true });

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'failed',
            error:
              'Local extension sources must be absolute daemon-host paths; relative paths are not supported over the daemon endpoint.',
          });
        });
        expect(prepareCalled).toBe(false);
      } finally {
        restore();
        await fsp.rm(path.dirname(localSource), {
          recursive: true,
          force: true,
        });
      }
    });

    it('rejects missing Windows local extension sources before queuing', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const source = 'C:\\Users\\test\\qwen-local-extension';

        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source, consent: true });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(`Install source not found: ${source}`);
        expect(bridge.extensionEvents).toEqual([]);
      } finally {
        restore();
      }
    });

    it('rejects extension source hosts on blocked networks', async () => {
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
          source: 'http://169.254.169.254/latest/meta-data',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`source` host is not allowed');
    });

    it('rejects extension source URLs with unsupported protocols', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      for (const source of [
        'http://example.com/repo',
        'ftp://example.com/repo',
        'file:///tmp/repo',
        'git@github.com:owner/repo.git',
      ]) {
        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({
            source,
            consent: true,
          });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('`source` must use https');
      }
    });

    it('rejects extension ssh source hosts with legacy private IP encodings', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      for (const source of [
        'git@0177.0.0.1:owner/repo.git',
        'git@0177.1:owner/repo.git',
        'git@0x7f.1:owner/repo.git',
        'git@127.0x1:owner/repo.git',
        'git@0x7f000001:owner/repo.git',
        'git@2130706433:owner/repo.git',
      ]) {
        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source, consent: true });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('`source` host is not allowed');
      }
    });

    it('rejects extension ssh source hosts with bracketed private IPv6 literals', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      for (const source of [
        'git@[::1]:owner/repo.git',
        'git@[fd00::1]:owner/repo.git',
        'git@[fe80::1]:owner/repo.git',
      ]) {
        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source, consent: true });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('`source` host is not allowed');
      }
    });

    it('rejects extension install refs that look like git options', async () => {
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
          ref: '--upload-pack=/bin/sh',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('`ref` must not start with "-"');
    });

    it.each([
      { persistence: undefined, expected: 'one_time' as const },
      { persistence: 'stored' as const, expected: 'stored' as const },
    ])(
      'accepts extension source credentials with $expected persistence',
      async ({ persistence, expected }) => {
        let captured: PrepareExtensionInstallOptions | undefined;
        const restore = mockExtensionManagerMethods({
          async prepareExtensionInstall(options) {
            captured = options;
            return testExtension('credentialed-extension');
          },
        });
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('X-Qwen-Client-Id', 'client-1')
            .send({
              source:
                'https://user:fine-grained-token@example.com/repository.git',
              consent: true,
              ...(persistence ? { credentialPersistence: persistence } : {}),
            });

          expect(res.status).toBe(202);
          await vi.waitFor(() => expect(captured).toBeDefined());
          expect(captured).toMatchObject({
            installMetadata: {
              source: 'https://example.com/repository.git',
              type: 'git',
            },
            gitCredential: {
              username: 'user',
              password: 'fine-grained-token',
              persistence: expected,
            },
          });
          expect(captured?.installMetadata).not.toHaveProperty('networkPolicy');
          await vi.waitFor(() =>
            expect(bridge.extensionEvents.at(-1)).toMatchObject({
              status: 'installed',
              credentialPersistence: expected,
              ...(expected === 'one_time'
                ? {}
                : { source: 'https://example.com/repository.git' }),
            }),
          );
          expect(JSON.stringify(bridge.extensionEvents)).not.toContain(
            'fine-grained-token',
          );
          if (expected === 'one_time') {
            expect(bridge.extensionEvents.at(-1)).not.toHaveProperty('source');
          }
        } finally {
          restore();
        }
      },
    );

    it('rejects credential persistence without URL credentials', async () => {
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
          source: 'https://example.com/repository.git',
          credentialPersistence: 'stored',
          consent: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('requires source URL credentials');
    });

    it.each([
      {
        body: {
          source: 'https://user:token@example.com/repository.git',
          credentialPersistence: 'forever',
        },
        error: '`credentialPersistence` must be "stored" or "one_time"',
      },
      {
        body: { source: 'https://@example.com/repository.git' },
        error: '`source` credentials are invalid',
      },
      {
        body: { source: 'https://user:token%0D@example.com/repository.git' },
        error: '`source` credentials are invalid',
      },
      {
        body: { source: 'https://user:token%C2%85@example.com/repository.git' },
        error: '`source` credentials are invalid',
      },
      {
        body: { source: 'https://user:token@example.com/extension.zip' },
        error: 'Git credentials require an HTTPS Git install source.',
      },
      {
        body: {
          source: 'https://user:token@example.com/repository.git',
          autoUpdate: true,
        },
        error: '`autoUpdate` is not supported with one-time credentials',
      },
    ])(
      'rejects invalid credentialed install input',
      async ({ body, error }) => {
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
          .send({ ...body, consent: true });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(error);
      },
    );
  });
});
