/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createGitHubPrReconciler } from '../inbox/github-pr-reconcile.js';
import { registerChannelWebhookRoutes } from './channel-webhooks.js';
import { registerInboxGitHubPrRoutes } from './inbox-github-pr.js';

const secret = randomUUID();
const path = '/inbox/github/webhooks/pull_request';
const repo = {
  full_name: 'Org/Repo',
  html_url: 'https://GHE.example/Org/Repo',
};
const sha = 'a'.repeat(40);
const pr = {
  number: 3,
  state: 'open',
  merged: false,
  head: { sha },
  base: { repo },
};
const body = {
  action: 'synchronize',
  number: 3,
  repository: repo,
  pull_request: pr,
};

async function listen(app: express.Application) {
  // Match Supertest's IPv4 destination and reuse one listener per test.
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  await once(server, 'listening');
  return request(server);
}

async function fixture(
  state: 'open' | 'closed' | 'merged' = 'open',
  readHeadSha = sha,
) {
  const app = express();
  const observe = vi.fn(async () => {});
  const read = vi.fn(async () => ({ state, headSha: readHeadSha }));
  const warn = vi.fn();
  const { webhook } = createGitHubPrReconciler({
    repositories: ['ghe.example/Org/Repo'],
    read,
    observe,
  });
  registerInboxGitHubPrRoutes(app, { secret, webhook, daemonLog: { warn } });
  const client = await listen(app);
  const send = (raw: string | Buffer, id: string = randomUUID()) =>
    client
      .post(path)
      .type('json')
      .set('X-GitHub-Delivery', id)
      .set('X-GitHub-Event', 'pull_request')
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
      )
      .send(raw);
  return { send, read, observe, warn };
}

it.each([
  ['synchronize', 'open', 'pr_push'],
  ['reopened', 'open', 'pr_reopened'],
  ['closed', 'closed', 'pr_closed'],
  ['closed', 'merged', 'pr_closed'],
] as const)(
  'projects only authenticated PR fields for %s (%s)',
  async (action, state, kind) => {
    const { send, observe, read } = await fixture(state);
    const deliveryId = randomUUID();
    const raw = JSON.stringify(
      {
        ...body,
        action,
        workspaceId: 'outside',
        modelServiceId: 'other',
        taskType: 'verify-pr',
        pull_request: {
          ...pr,
          state: action === 'closed' ? 'closed' : 'open',
          merged: state === 'merged',
        },
      },
      null,
      2,
    );
    await send(raw, deliveryId).expect(202);
    await send(raw, deliveryId).expect(202);
    expect(read).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls).toEqual([
      [
        {
          kind,
          repository: 'ghe.example/org/repo',
          prNumber: 3,
          headSha: sha,
          deliveryId,
        },
      ],
    ]);
  },
);

it('rechecks a new delivery ID without repeating an unchanged observation', async () => {
  const { send, read, observe } = await fixture();
  const raw = JSON.stringify(body);
  await send(raw).expect(202);
  await send(raw).expect(202);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observe).toHaveBeenCalledTimes(1);
});

it.each([
  'https://ghe.example:8443/Org/Repo',
  'https://www.ghe.example:8443/Org/Repo',
])('maps %s to the normalized repository identity', async (htmlUrl) => {
  const enterprise = {
    ...repo,
    html_url: htmlUrl,
  };
  const { send, read, observe } = await fixture();
  await send(
    JSON.stringify({
      ...body,
      repository: enterprise,
      pull_request: { ...pr, base: { repo: enterprise } },
    }),
  ).expect(202);
  expect(read).toHaveBeenCalledWith({
    host: 'ghe.example',
    repo: 'org/repo',
    number: 3,
  });
  expect(observe).toHaveBeenCalledTimes(1);
});

it('accepts a SHA-256 64-hex head SHA', async () => {
  const sha256 = 'b'.repeat(64);
  const { send, read, observe } = await fixture('open', sha256);
  await send(
    JSON.stringify({
      ...body,
      pull_request: { ...pr, head: { sha: sha256 } },
    }),
  ).expect(202);
  expect(read).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'pr_push', headSha: sha256 }),
  );
});

it('mounts before JSON parsing and beside generic channel webhook routes', async () => {
  const app = express();
  const observe = vi.fn(async () => {});
  const read = vi.fn(async () => ({ state: 'open' as const, headSha: sha }));
  registerChannelWebhookRoutes(app, {
    getChannelsConfig: () => ({}),
    safeBody: () => ({}),
    enqueueWebhookTask: async () => ({ accepted: true as const }),
  });
  const { webhook } = createGitHubPrReconciler({
    repositories: ['ghe.example/Org/Repo'],
    read,
    observe,
  });
  registerInboxGitHubPrRoutes(app, { secret, webhook });
  app.use(express.json());
  const raw = JSON.stringify(body);
  const client = await listen(app);
  await client
    .post(path)
    .type('json')
    .set('X-GitHub-Delivery', randomUUID())
    .set('X-GitHub-Event', 'pull_request')
    .set(
      'X-Hub-Signature-256',
      `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    )
    .send(raw)
    .expect(202);
  expect(observe).toHaveBeenCalledTimes(1);
});

it('acknowledges authenticated events with no actionable PR transition without reading', async () => {
  const { send, read, observe, warn } = await fixture();
  const raw = JSON.stringify(body);
  await send(raw).set('X-GitHub-Event', 'push').expect(202);
  await send(JSON.stringify({ zen: 'hello', hook_id: 1 }))
    .set('X-GitHub-Event', 'ping')
    .expect(202);
  await send(JSON.stringify({ ...body, action: 'opened' })).expect(202);
  await send(JSON.stringify({ ...body, action: 'labeled' })).expect(202);
  expect(read).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it('rejects wrong signatures, malformed and oversized bodies before reading', async () => {
  const { send, read } = await fixture();
  const raw = JSON.stringify(body);
  await send(raw)
    .set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
    .expect(401);
  await send(raw).unset('X-Hub-Signature-256').expect(401);
  await send(raw, 'invalid').expect(400);
  await send(raw).type('text').expect(415);
  await send('{').expect(400);
  await send(raw + ' '.repeat(1024 * 1024)).expect(413);
  const withUrl = (htmlUrl: string) => {
    const repository = { ...repo, html_url: htmlUrl };
    return {
      repository,
      pull_request: { ...pr, base: { repo: repository } },
    };
  };
  for (const invalid of [
    { number: '3' },
    { number: 4 },
    { pull_request: { ...pr, merged: 'false' } },
    { pull_request: { ...pr, head: { sha: 'abc' } } },
    {
      pull_request: {
        ...pr,
        base: { repo: { ...repo, full_name: 'other/repo' } },
      },
    },
    withUrl('https://other@ghe.example/Org/Repo'),
    withUrl('https://ghe.example/Org/Repo?tab=readme'),
    withUrl('https://ghe.example/Org/Repo#readme'),
    { action: 'closed', pull_request: { ...pr, state: 'open' } },
    { action: 'synchronize', pull_request: { ...pr, merged: true } },
  ])
    await send(JSON.stringify({ ...body, ...invalid })).expect(400);
  const other = { ...repo, html_url: 'https://github.com/Org/Repo' };
  await send(
    JSON.stringify({
      ...body,
      repository: other,
      pull_request: { ...pr, base: { repo: other } },
    }),
  ).expect(403);
  expect(read).not.toHaveBeenCalled();
});

it('rejects genuinely compressed bodies before reading', async () => {
  const { send, read, observe } = await fixture();
  const raw = Buffer.from(JSON.stringify(body));
  for (const [encoding, compress] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const) {
    await send(compress(raw)).set('Content-Encoding', encoding).expect(400);
  }
  expect(read).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
});

it('does not acknowledge or remember failed admission', async () => {
  const { send, observe } = await fixture();
  observe.mockRejectedValueOnce(new Error(secret));
  const id = randomUUID();
  const response = await send(JSON.stringify(body), id).expect(503);
  expect(response.text).not.toContain(secret);
  await send(JSON.stringify(body), id).expect(202);
  expect(observe).toHaveBeenCalledTimes(2);
});

it('logs secret-free rejections for bad signatures and observer failures', async () => {
  const { send, observe, warn } = await fixture();
  const raw = JSON.stringify(body);
  const invalidId = randomUUID();
  const rejected = await send(raw, invalidId)
    .set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
    .expect(401);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith('Inbox GitHub PR webhook rejected', {
    status: 401,
    deliveryId: invalidId,
    outcome: 'invalid-signature',
  });
  expect(rejected.text).not.toContain(secret);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);

  const failedId = randomUUID();
  observe.mockRejectedValueOnce(new Error(secret));
  const failed = await send(raw, failedId).expect(503);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 503,
    deliveryId: failedId,
    outcome: 'webhook-failed',
  });
  expect(failed.text).not.toContain(secret);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
});

it('rejects invalid signatures with 401 when no daemonLog is injected', async () => {
  const app = express();
  registerInboxGitHubPrRoutes(app, {
    secret,
    webhook: vi.fn(async () => true),
  });
  const client = await listen(app);
  await client
    .post(path)
    .type('json')
    .set('X-GitHub-Delivery', randomUUID())
    .set('X-GitHub-Event', 'pull_request')
    .set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
    .send(JSON.stringify(body))
    .expect(401);
});

it('logs a classified warning for every rejection outcome', async () => {
  const { send, warn } = await fixture();
  const raw = JSON.stringify(body);
  await send(gzipSync(Buffer.from(raw)))
    .set('Content-Encoding', 'gzip')
    .expect(400);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 400,
    deliveryId: expect.any(String),
    outcome: 'body-rejected',
  });
  await send(raw).type('text').expect(415);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 415,
    deliveryId: expect.any(String),
    outcome: 'unsupported-content-type',
  });
  await send(JSON.stringify({ ...body, number: '3' })).expect(400);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 400,
    deliveryId: expect.any(String),
    outcome: 'invalid-payload',
  });
  const other = { ...repo, html_url: 'https://github.com/Org/Repo' };
  await send(
    JSON.stringify({
      ...body,
      repository: other,
      pull_request: { ...pr, base: { repo: other } },
    }),
  ).expect(403);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 403,
    deliveryId: expect.any(String),
    outcome: 'repository-not-allowed',
  });
  expect(warn).toHaveBeenCalledTimes(4);
});

it('logs canonical or invalid delivery IDs on rejected requests', async () => {
  const { send, warn } = await fixture();
  const raw = JSON.stringify(body);
  for (const invalidId of ['a'.repeat(15_360), 'deadbeef', '-'.repeat(64)]) {
    const response = await send(raw, invalidId)
      .set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
      .expect(401);
    expect(response.text).not.toContain(secret);
    expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
      status: 401,
      deliveryId: '<invalid>',
      outcome: 'invalid-signature',
    });
  }
  expect(warn).toHaveBeenCalledTimes(3);
  for (const [, context] of warn.mock.calls) {
    expect(context.deliveryId.length).toBeLessThanOrEqual(64);
  }
  const canonicalId = randomUUID();
  await send(raw, canonicalId.toUpperCase())
    .set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
    .expect(401);
  expect(warn).toHaveBeenLastCalledWith('Inbox GitHub PR webhook rejected', {
    status: 401,
    deliveryId: canonicalId,
    outcome: 'invalid-signature',
  });
});
