/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  runChannelDaemonWorker,
  type ChannelDaemonWorkerHandle,
} from './support/commands/channel/daemon-worker.js';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { updateCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import type { ChannelWorkerManager } from './channel-worker-manager.js';
import { createBoundChannelDeliveryHandler } from './run-qwen-serve.js';

vi.mock('./support/commands/channel/runtime.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./support/commands/channel/runtime.js')
  >()),
  loadChannelsFromExtensions: async () => 0,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  resetHomeEnvBootstrapForTesting();
});

it('delivers authorized results through the generic webhook worker to a real receiver', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'generic-webhook-delivery-')),
  );
  const workspace = path.join(root, 'workspace');
  const qwenHome = path.join(root, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(qwenHome);
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
  ]) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(root, 'system.json'));
  vi.stubEnv(
    'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    path.join(root, 'defaults.json'),
  );
  resetHomeEnvBootstrapForTesting();

  const requests: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    contentType?: string;
    body: string;
  }> = [];
  let receiverError: number | 'disconnect' | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: body.toString('utf8'),
      });
      if (receiverError === 'disconnect') {
        request.socket.destroy();
        return;
      }
      response.writeHead(receiverError ?? (body.length > 4_096 ? 413 : 204));
      response.end();
    });
  });
  let worker: ChannelDaemonWorkerHandle | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    vi.stubEnv(
      'TEST_GENERIC_WEBHOOK_URL',
      `http://127.0.0.1:${address.port}/receive?key=url-secret`,
    );
    vi.stubEnv('TEST_GENERIC_WEBHOOK_TOKEN', 'test-bearer-token');
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        channels: {
          reports: {
            type: 'generic-webhook',
            webhookUrl: '$TEST_GENERIC_WEBHOOK_URL',
            bearerToken: '$TEST_GENERIC_WEBHOOK_TOKEN',
            allowPrivateNetwork: true,
          },
        },
      }),
    );
    const createSession = vi.fn(async () => {
      throw new Error('Delivery must not start an agent session');
    });
    worker = await runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace,
      selection: { mode: 'names', names: ['reports'] },
      loadDaemonSdk: async () => ({
        DaemonClient: class {
          async capabilities() {
            return { features: [], workspaceCwd: workspace };
          }
          async requestRest(): Promise<never> {
            throw new Error('Delivery must not call session APIs');
          }
        },
        DaemonSessionClient: {
          createOrAttach: createSession,
          resume: createSession,
          resetWorktree: createSession,
        },
      }),
    });
    expect(worker.channels).toEqual(['reports']);
    expect(requests).toEqual([]);
    const runningWorker = worker;
    const manager = {
      async deliverChannelMessage(cwd, request) {
        expect(cwd).toBe(workspace);
        await runningWorker.deliverChannelMessage(request);
        return { delivered: true as const };
      },
    } satisfies Pick<ChannelWorkerManager, 'deliverChannelMessage'>;
    const authorizations = new ChannelDeliveryAuthorizationStore();
    const handler = createBoundChannelDeliveryHandler(
      workspace,
      () => manager as ChannelWorkerManager,
      authorizations,
      undefined,
      undefined,
      qwenHome,
    );
    const target = {
      channelName: 'reports',
      type: 'chat' as const,
      id: 'default',
    };
    const scheduled = {
      sessionId: 'persistent-session',
      taskId: 'daily-report',
      firedAt: 100,
      deliveryId: 'daily-report:100',
      source: 'scheduled' as const,
      target,
      text: '# Scheduled report\n\n**完成** ✅',
    };
    authorizations.registerScheduledTask(workspace, {
      sessionId: scheduled.sessionId,
      taskId: scheduled.taskId,
      target,
      recurring: true,
    });
    await expect(
      handler({ ...scheduled, target: { ...target, id: 'other' } }),
    ).resolves.toMatchObject({
      status: 'failed',
      code: 'channel_delivery_invalid',
    });
    expect(requests).toEqual([]);
    await expect(handler(scheduled)).resolves.toEqual({ status: 'delivered' });

    authorizations.authorizePrompt(workspace, {
      sessionId: scheduled.sessionId,
      deliveryId: 'prompt-1',
      target,
    });
    await expect(
      handler({
        sessionId: scheduled.sessionId,
        deliveryId: 'prompt-1',
        promptId: 'prompt-1',
        source: 'prompt',
        target,
        text: 'Prompt result',
      }),
    ).resolves.toEqual({ status: 'delivered' });
    await runningWorker.deliverChannelMessage({
      deliveryId: 'notify-1',
      channelName: 'reports',
      target: { type: 'chat', id: 'default' },
      text: 'Notification',
    });
    await expect(
      runningWorker.deliverChannelMessage({
        deliveryId: 'invalid-notify',
        channelName: 'reports',
        target: { type: 'chat', id: 'other' },
        text: 'Must not be sent',
      }),
    ).rejects.toMatchObject({ disposition: 'permanent' });
    expect(createSession).not.toHaveBeenCalled();
    expect(requests).toEqual(
      [scheduled.text, 'Prompt result', 'Notification'].map((text) => ({
        method: 'POST',
        url: '/receive?key=url-secret',
        authorization: 'Bearer test-bearer-token',
        contentType: 'application/json',
        body: JSON.stringify({ version: 1, text }),
      })),
    );

    await Storage.runWithResolvedRuntimeBaseDir(qwenHome, () =>
      updateCronTasks(workspace, () => [
        {
          id: scheduled.taskId,
          sessionId: scheduled.sessionId,
          cron: '* * * * *',
          prompt: 'Generate a report',
          recurring: true,
          createdAt: 1,
          lastFiredAt: null,
          delivery: { kind: 'channel', target },
        },
      ]),
    );
    const report = 'Verified 13 rows.'.padEnd(600, 'r');
    const firstProgress = 'p'.repeat(3_700) + '\n\n';
    const secondProgress = 'q'.repeat(100) + '\n\n';
    const combined = firstProgress + secondProgress + report;
    const send = async (firedAt: number, status?: number | 'disconnect') => {
      const fire = {
        ...scheduled,
        firedAt,
        deliveryId: `daily-report:${firedAt}`,
      };
      receiverError = undefined;
      await expect(
        handler({ ...fire, stage: 'interim', text: 'Waiting' }),
      ).resolves.toEqual({ status: 'delivered' });
      receiverError = status;
      const firstFinalRequest = requests.length;
      const result = await handler({
        ...fire,
        deliveryId: `${fire.deliveryId}:final`,
        stage: 'final',
        text: combined,
        replyStarts: [
          firstProgress.length,
          firstProgress.length + secondProgress.length,
        ],
      });
      return {
        result,
        payloads: requests
          .slice(firstFinalRequest)
          .map(({ body }) => JSON.parse(body)),
      };
    };

    const combinedPayload = { version: 1, text: combined };
    const reportPayload = { version: 1, text: report };
    await expect(send(200)).resolves.toEqual({
      result: { status: 'delivered' },
      payloads: [combinedPayload, reportPayload],
    });
    await expect(send(300, 413)).resolves.toMatchObject({
      result: { status: 'failed' },
      payloads: [combinedPayload, reportPayload],
    });
    await expect(send(400, 503)).resolves.toMatchObject({
      result: { status: 'failed' },
      payloads: [combinedPayload],
    });
    await expect(send(500, 'disconnect')).resolves.toMatchObject({
      result: { status: 'failed' },
      payloads: [combinedPayload],
    });
  } finally {
    try {
      await worker?.close();
    } finally {
      try {
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          });
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
