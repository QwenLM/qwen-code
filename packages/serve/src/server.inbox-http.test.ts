/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
} from './__tests__/server-test-fixture.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import * as model from './inbox/conversation-model.js';
import * as daemonAgent from './inbox/daemon-agent.js';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';

const baseUrl = 'http://gateway.example:8080/team/v1';
const grant = { inboxHttpModelBaseUrls: [baseUrl] };
const http = expect.objectContaining({
  id: expect.stringMatching(/^inbox-http:/),
  label: expect.stringContaining('HTTP · openai · gateway.example:8080'),
});
const secure = expect.objectContaining({ id: 'secure(openai)' });

async function startInbox(userServe: Partial<typeof grant>) {
  const home = process.env['QWEN_HOME']!;
  const workspace = join(home, 'project');
  const modelProviders = {
    openai: [
      { id: 'gateway', baseUrl, envKey: 'TEST_KEY' },
      { id: 'secure', baseUrl: 'https://safe.example/v1', envKey: 'TEST_KEY' },
    ],
  };
  await mkdir(join(workspace, '.qwen'), { recursive: true });
  await writeFile(
    join(workspace, '.qwen/settings.json'),
    JSON.stringify({ serve: grant }),
  );
  const writeUser = (serve: Partial<typeof grant>) =>
    writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ modelProviders, serve }),
    );
  await writeUser(userServe);
  const start = vi.spyOn(daemonAgent, 'startDaemonInboxAgent');
  onTestFinished(() => start.mockRestore());
  const deviceFlowRegistry = new DeviceFlowRegistry({
    events: { publish: () => {} },
    resolveProvider: () => undefined,
  });
  onTestFinished(() => deviceFlowRegistry.dispose());
  const app = createServeApp(
    { ...baseOpts, workspace, token: 'test-token' },
    undefined,
    {
      bridge: fakeBridge(),
      deviceFlowRegistry,
      primaryWorkspaceTrusted: true,
      serveAppLifecycle: new ServeAppLifecycleController(),
      manageScheduledTaskSessions: true,
      daemonEnv: { QWEN_SERVE_ACP_HTTP: '0', TEST_KEY: 'fixture' },
    },
  );
  const headers = {
    Host: `127.0.0.1:${baseOpts.port}`,
    Authorization: 'Bearer test-token',
  };
  const discover = async (): Promise<Array<{ id: string; label: string }>> =>
    (await request(app).get('/daemon/inbox/agent').set(headers).expect(200))
      .body.models;
  const initial = await discover();
  // The first GET already uses live config. Check the startup snapshot separately.
  const boot = start.mock.calls[0]?.[1].boot;
  expect(boot?.routes.map(({ id }) => id)).toEqual(initial.map(({ id }) => id));
  return { app, headers, initial, discover, writeUser };
}

it('seeds the Inbox boot snapshot with HTTP routes granted by the user', async () => {
  const { initial } = await startInbox(grant);
  expect(initial).toEqual([http, secure]);
});

it('ignores workspace grants at boot, tracks live user grants and skips HTTP defaults', async () => {
  const { app, headers, initial, discover, writeUser } = await startInbox({});
  expect(initial).toEqual([secure]);
  await writeUser(grant);
  expect(await discover()).toEqual([http, secure]);
  const complete = vi.spyOn(model, 'completeInboxDecision').mockResolvedValue(
    JSON.stringify({
      kind: 'answer',
      answer: 'ok',
      citations: { caseIds: [], episodeIds: [], policyIds: [] },
    }),
  );
  onTestFinished(() => complete.mockRestore());
  await request(app)
    .post('/daemon/inbox/agent/manage')
    .set(headers)
    .send({ message: 'Explain the default policy' })
    .expect(200);
  expect(complete.mock.calls.map(([route]) => route.id)).toEqual([
    'secure(openai)',
  ]);
  await writeUser({});
  expect(await discover()).toEqual([secure]);
});
