/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  restoreEnv,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';

describe('createServeApp', () => {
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
