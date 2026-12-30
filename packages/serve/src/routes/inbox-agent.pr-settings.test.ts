/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentRoutes } from './inbox-agent.js';

const settingsMock = vi.hoisted(() => ({ prSettings: vi.fn() }));
vi.mock('../inbox/github-pr-settings.js', () => ({
  prSettings: settingsMock.prSettings,
}));

const servers: Array<ReturnType<express.Application['listen']>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

interface StartOptions {
  disablePrSettings?: boolean;
  prTasks?: Parameters<typeof registerInboxAgentRoutes>[1]['prTasks'];
}

async function start(options: StartOptions = {}) {
  const app = express();
  app.use(express.json());
  registerInboxAgentRoutes(app, {
    runtimeToken: 'test',
    prTasks: options.prTasks,
    disablePrSettings: options.disablePrSettings,
    strictGate: (_req, _res, next) => next(),
    events: () => [],
    config: () => ({ env: {}, modelProviders: { openai: [] } }),
    registry: {
      list: () => [],
      getByWorkspaceId: () => undefined,
    },
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  tagListener(server, { kind: 'primary' });
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/daemon/inbox/agent`;
  return (body?: unknown, token = 'test', suffix = '') =>
    fetch(`${baseUrl}${suffix}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
}

it('serves PR settings through the primary handler and maps failures to 409', async () => {
  settingsMock.prSettings.mockReset();
  const view = {
    revision: 'r',
    enabled: false,
    modelServiceId: '',
    maxConcurrentTasks: 1,
    repositories: {},
    models: [],
  };
  const request = await start();
  settingsMock.prSettings.mockResolvedValueOnce(view);
  const get = await request(undefined, 'test', '/../github-pr-settings');
  expect(get.status).toBe(200);
  expect(await get.json()).toEqual(view);
  expect(settingsMock.prSettings.mock.calls[0]?.[1]).toBeUndefined();
  expect(typeof settingsMock.prSettings.mock.calls[0]?.[3]).toBe('function');
  const body = {
    revision: 'r',
    enabled: true,
    modelServiceId: 'flash(openai)',
    maxConcurrentTasks: 2,
    repositories: { 'github.com/team/repo': 'ws' },
  };
  settingsMock.prSettings.mockResolvedValueOnce(view);
  const post = await request(body, 'test', '/../github-pr-settings');
  expect(post.status).toBe(200);
  expect(await post.json()).toEqual(view);
  expect(settingsMock.prSettings.mock.calls[1]?.[1]).toEqual(body);
  settingsMock.prSettings.mockRejectedValueOnce(new Error('private detail'));
  const failed = await request(body, 'test', '/../github-pr-settings');
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({
    error: 'PR settings unavailable or changed',
  });
});

it('hides PR settings from disabled profiles', async () => {
  settingsMock.prSettings.mockReset();
  const request = await start({ disablePrSettings: true });
  for (const body of [undefined, { enabled: true }])
    expect((await request(body, 'test', '/../github-pr-settings')).status).toBe(
      404,
    );
  expect(settingsMock.prSettings).not.toHaveBeenCalled();
});

it('wraps PR task lists and reports in the SDK envelopes', async () => {
  const task = {
    taskId: 't1',
    workspaceId: 'ws',
    repository: 'github.com/org/repo',
    prNumber: 1,
    headSha: 'a'.repeat(40),
    action: 'review' as const,
    modelServiceId: 'flash',
    state: 'succeeded' as const,
    failureCode: undefined,
    sessionId: undefined,
  };
  const list = vi.fn(() => [task]);
  const report = vi.fn(async () => 'ok');
  const request = await start({
    prTasks: { list, report, usage: vi.fn() },
  });
  const listRes = await request(
    undefined,
    'test',
    '/../github-pr-tasks?workspaceId=ws',
  );
  expect(listRes.status).toBe(200);
  expect(await listRes.json()).toEqual({ tasks: [task] });
  expect(list).toHaveBeenCalledWith('ws');
  const reportRes = await request(
    undefined,
    'test',
    '/../github-pr-tasks/t1/report?workspaceId=ws',
  );
  expect(reportRes.status).toBe(200);
  expect(await reportRes.json()).toEqual({ report: 'ok' });
  expect(report).toHaveBeenCalledWith('ws', 't1');
});
