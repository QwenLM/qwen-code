/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  type ExtensionInstallMetadata,
  type PrepareExtensionInstallOptions,
} from '@qwen-code/qwen-code-core';
import { type ServeOptions } from './types.js';
import {
  testExtension,
  mockExtensionManagerMethods,
} from './__tests__/server-extension-fixture.js';

describe('createServeApp', () => {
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
