/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import {
  authenticatePrWebhook,
  githubPrWebhookPath,
} from './routes/inbox-github-pr.js';
import { expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
} from './__tests__/server-test-fixture.js';

it('authenticates original bytes before channel webhooks or JSON parsing', async () => {
  const secret = randomUUID();
  const webhook = vi.fn(async () => true);
  const enqueueChannelWebhookTask = vi.fn(async () => ({
    accepted: true as const,
  }));
  const app = createServeApp(baseOpts, undefined, {
    bridge: fakeBridge(),
    githubPrTasks: { secret, webhook },
    enqueueChannelWebhookTask,
  });
  const repo = {
    full_name: 'Org/Repo',
    html_url: 'https://github.com/Org/Repo',
  };
  const sha = 'a'.repeat(40);
  const raw = JSON.stringify(
    {
      action: 'synchronize',
      number: 7,
      repository: repo,
      pull_request: {
        number: 7,
        state: 'open',
        merged: false,
        head: { sha },
        base: { repo },
      },
    },
    null,
    2,
  );
  const id = randomUUID();
  const cold = express();
  const awaken = vi.fn();
  cold.post(githubPrWebhookPath, async (req, res, next) => {
    if (await authenticatePrWebhook(req, res, secret)) {
      awaken();
      next();
    }
  });
  cold.use(app);
  const send = (body: string) =>
    request(cold)
      .post('/channels/github/webhooks/pull_request')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .type('json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', id)
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
      )
      .send(body);
  await send(raw + ' ').expect(401);
  expect(awaken).not.toHaveBeenCalled();
  await send(raw).expect(202);
  expect(awaken).toHaveBeenCalledOnce();
  expect(webhook).toHaveBeenCalledExactlyOnceWith({
    repository: 'github.com/org/repo',
    prNumber: 7,
    kind: 'pr_push',
    headSha: sha,
    deliveryId: id,
  });
  expect(enqueueChannelWebhookTask).not.toHaveBeenCalled();
});

it('shares the pre-auth mutation limiter on the PR webhook route', async () => {
  const secret = randomUUID();
  const app = createServeApp(
    { ...baseOpts, rateLimit: true, rateLimitMutation: 1 },
    undefined,
    {
      bridge: fakeBridge(),
      githubPrTasks: { secret, webhook: vi.fn(async () => true) },
    },
  );
  const repo = {
    full_name: 'Org/Repo',
    html_url: 'https://github.com/Org/Repo',
  };
  const raw = JSON.stringify({
    action: 'synchronize',
    number: 7,
    repository: repo,
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { sha: 'a'.repeat(40) },
      base: { repo },
    },
  });
  const send = () =>
    request(app)
      .post('/channels/github/webhooks/pull_request')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', randomUUID())
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
      )
      .send(raw);
  await send().expect(202);
  await send().expect(429);
});

it('shares the pre-auth token bucket between the PR route and generic channel webhooks', async () => {
  const secret = randomUUID();
  const app = createServeApp(
    { ...baseOpts, rateLimit: true, rateLimitMutation: 1 },
    undefined,
    {
      bridge: fakeBridge(),
      githubPrTasks: { secret, webhook: vi.fn(async () => true) },
      enqueueChannelWebhookTask: vi.fn(async () => ({
        accepted: true as const,
      })),
    },
  );
  const repo = {
    full_name: 'Org/Repo',
    html_url: 'https://github.com/Org/Repo',
  };
  const raw = JSON.stringify({
    action: 'synchronize',
    number: 7,
    repository: repo,
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { sha: 'a'.repeat(40) },
      base: { repo },
    },
  });
  await request(app)
    .post('/channels/github/webhooks/pull_request')
    .set('Host', `127.0.0.1:${baseOpts.port}`)
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', 'pull_request')
    .set('X-GitHub-Delivery', randomUUID())
    .set(
      'X-Hub-Signature-256',
      `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    )
    .send(raw)
    .expect(202);
  await request(app)
    .post('/channels/telegram/webhooks/x')
    .set('Host', `127.0.0.1:${baseOpts.port}`)
    .set('Content-Type', 'application/json')
    .send('{}')
    .expect(429);
});

it('throttles unsigned PR webhook floods before authentication', async () => {
  const secret = randomUUID();
  const app = createServeApp(
    { ...baseOpts, rateLimit: true, rateLimitMutation: 1 },
    undefined,
    {
      bridge: fakeBridge(),
      githubPrTasks: { secret, webhook: vi.fn(async () => true) },
    },
  );
  const repo = {
    full_name: 'Org/Repo',
    html_url: 'https://github.com/Org/Repo',
  };
  const raw = JSON.stringify({
    action: 'synchronize',
    number: 7,
    repository: repo,
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { sha: 'a'.repeat(40) },
      base: { repo },
    },
  });
  const send = () =>
    request(app)
      .post('/channels/github/webhooks/pull_request')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', randomUUID())
      .send(raw);
  await send().expect(401);
  await send().expect(429);
});
