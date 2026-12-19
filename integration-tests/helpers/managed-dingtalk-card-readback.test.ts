/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { channelInputText } from '../../packages/core/src/managed-runtime/managed-channel-operations.js';

const channelId = 'h5e-smoke-test17813';
const eventId = 'dingtalk:stream-event';
const deliveryId = 'chin-ding:reply';
const channelList = '/v1/agent-channels?limit=100';
const deliveries = `/v1/agent-channels/${channelId}/deliveries`;
const deliveryPath = `${deliveries}/chin-ding%3Areply`;
const trackId = `qwen-managed-${createHash('sha256').update(deliveryId).digest('hex').slice(0, 32)}`;
const admitted = {
  platform_event_id: eventId,
  state: 'admitted',
  input_id: 'chin-ding',
};
const delivered = {
  object: 'agent.channel.delivery',
  id: deliveryId,
  channel_id: channelId,
  state: 'delivered',
  segments: [0, 1].map((ordinal) => ({
    ordinal,
    segment_id: `${deliveryId}:${ordinal}`,
    provider_receipt: trackId,
  })),
};
const page = (data: unknown[]) => ({ object: 'list', data, has_more: false });
const channel = (routes: unknown[]) =>
  page([{ id: channelId, platform: 'dingtalk', state: 'connected', routes }]);

let server: Server;
let origin: string;
let replies: { status?: number; body: unknown }[];
let requests: { method?: string; path: string; headers: IncomingHttpHeaders }[];

beforeEach(async () => {
  replies = [];
  requests = [];
  server = createServer((request, response) => {
    const reply = replies.shift();
    requests.push({
      method: request.method,
      path: request.url ?? '',
      headers: request.headers,
    });
    response.writeHead(reply?.status ?? (reply ? 200 : 500), {
      'content-type': 'application/json',
    });
    response.end(JSON.stringify(reply ? reply.body : {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function run(args: string[], auth: NodeJS.ProcessEnv = {}) {
  return promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('./managed-dingtalk-card-readback.ts', import.meta.url),
      ),
      ...args,
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      timeout: 15_000,
      env: {
        ...process.env,
        SMOKE_PUBLIC_URL: origin,
        SMOKE_CHANNEL_ID: channelId,
        SMOKE_TENANT: 'test-tenant',
        SMOKE_ACTOR: 'test-actor',
        QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: 'X-Smoke-Actor',
        SMOKE_PUBLIC_SIGNING_KEY: '',
        ...auth,
      },
    },
  );
}

it('follows signed pagination and checks both empty histories', async () => {
  const signingKey = 'a-test-key-for-the-readback-fixture';
  replies.push(
    { body: { ...page([]), has_more: true, next_cursor: 'next+/=' } },
    { body: channel([]) },
    { body: page([]) },
  );
  const result = await run(['--baseline'], {
    QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: '',
    SMOKE_PUBLIC_SIGNING_KEY: signingKey,
  });
  expect(JSON.parse(result.stdout)).toEqual({ routes: 0, deliveries: 0 });
  expect(requests.map(({ path }) => path)).toEqual([
    channelList,
    `${channelList}&cursor=next%2B%2F%3D`,
    `${deliveries}?limit=2`,
  ]);
  for (const { path, method, headers } of requests) {
    const [pathname, query] = path.split('?');
    const canonical = [
      'qwen-broker-auth-v1',
      'GET',
      pathname,
      query,
      'test-tenant',
      'test-actor',
      headers['x-qwen-signature-timestamp'],
      createHash('sha256').update('').digest('hex'),
      '',
    ].join('\n');
    expect(method).toBe('GET');
    expect(headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', signingKey).update(canonical).digest('hex')}`,
    );
  }
});

it('stops the baseline once the channel has a route', async () => {
  replies.push({ body: channel([admitted]) }, { body: page([]) });
  await expect(run(['--baseline'])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('already has routes'),
  });
  expect(requests.map(({ path }) => path)).toEqual([channelList]);
});

it('reads a baseline from localhost in trusted actor mode', async () => {
  replies.push({ body: channel([]) }, { body: page([]) });
  const result = await run(['--baseline'], {
    SMOKE_PUBLIC_URL: origin.replace('127.0.0.1', 'localhost'),
  });
  expect(JSON.parse(result.stdout)).toEqual({ routes: 0, deliveries: 0 });
  expect(requests.map(({ path }) => path)).toEqual([
    channelList,
    `${deliveries}?limit=2`,
  ]);
  expect(requests[0]?.headers['x-smoke-actor']).toBe('test-actor');
});

it('still rejects a non-loopback HTTP origin', async () => {
  await expect(
    run(['--baseline'], { SMOKE_PUBLIC_URL: 'http://example.invalid' }),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      'Use an HTTPS origin or a loopback HTTP origin',
    ),
  });
  expect(requests).toHaveLength(0);
});

it('requires an empty delivery history even when there are no routes', async () => {
  replies.push({ body: channel([]) }, { body: page([delivered]) });
  await expect(run(['--baseline'])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('empty delivery list'),
  });
  expect(requests.map(({ path }) => path)).toEqual([
    channelList,
    `${deliveries}?limit=2`,
  ]);
});

it('waits for admission and both receipts on the original card', async () => {
  replies.push(
    { body: channel([{ platform_event_id: eventId, state: 'staged' }]) },
    { body: channel([admitted]) },
    { status: 404, body: { error: { code: 'delivery_not_found' } } },
    { body: { ...delivered, state: 'partial' } },
    { body: delivered },
  );
  const result = await run(['--wait', eventId]);
  expect(JSON.parse(result.stdout)).toEqual({
    state: 'delivered',
    deliveryId,
    trackId,
    ordinals: [0, 1],
  });
  expect(requests.map(({ path }) => path)).toEqual([
    channelList,
    channelList,
    deliveryPath,
    deliveryPath,
    deliveryPath,
  ]);
  expect(
    requests.every(({ headers }) => headers['x-smoke-actor'] === 'test-actor'),
  ).toBe(true);
});

it('rejects an unrelated event before requesting a delivery', async () => {
  replies.push({
    body: channel([{ ...admitted, platform_event_id: 'dingtalk:old' }]),
  });
  await expect(run(['--wait', eventId])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('unrelated or extra route'),
  });
  expect(requests).toHaveLength(1);
});

it.each<[number, unknown, string]>([
  [401, { error: { code: 'unauthorized' } }, 'HTTP 401'],
  [404, { error: { code: 'channel_not_found' } }, 'HTTP 404'],
  [200, { ...delivered, state: 'unknown' }, 'settled as unknown'],
  [200, null, 'Unexpected delivery identity'],
  [200, { ...delivered, id: 'wrong-delivery' }, 'Unexpected delivery identity'],
  [
    200,
    { ...delivered, channel_id: 'wrong-channel' },
    'Unexpected delivery identity',
  ],
  [
    200,
    {
      ...delivered,
      segments: [
        { ...delivered.segments[0], ordinal: 1 },
        delivered.segments[1],
      ],
    },
    'two ordered receipts',
  ],
  [
    200,
    {
      ...delivered,
      segments: [
        { ...delivered.segments[0], segment_id: 'wrong-segment' },
        delivered.segments[1],
      ],
    },
    'two ordered receipts',
  ],
  [
    200,
    { ...delivered, segments: delivered.segments.slice(0, 1) },
    'two ordered receipts',
  ],
  [
    200,
    {
      ...delivered,
      segments: [
        delivered.segments[0],
        { ...delivered.segments[1], provider_receipt: 'text-receipt' },
      ],
    },
    'two ordered receipts',
  ],
])(
  'rejects a non-qualifying delivery response (%s, %s)',
  async (status, body, message) => {
    replies.push({ body: channel([admitted]) }, { status, body });
    await expect(run(['--wait', eventId])).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining(message),
    });
    expect(requests.map(({ path }) => path)).toEqual([
      channelList,
      deliveryPath,
    ]);
  },
);

it('accepts and retries one smoke event and diagnoses rejected prompts', async () => {
  const runId = 'test17813';
  const platformEventId = 'dingtalk:a&lt;b<c>d&e"f';
  const envelope = (
    platformEventId: string,
    overrides: { channelInstanceId?: string; text?: string } = {},
  ) =>
    channelInputText({
      channelInstanceId: channelId,
      accountId: 'test-account',
      accountGeneration: 1,
      platformEventId,
      semanticRevision: 1,
      routeId: 'test-route',
      routeRevision: 1,
      senderId: 'test-sender',
      chatId: null,
      threadId: null,
      subject: null,
      text: `H5E SMOKE ${runId}`,
      attachments: [],
      replyContext: null,
      ...overrides,
    });
  const acceptedEnvelope = envelope(platformEventId);
  type Message = {
    role: 'assistant' | 'user';
    content: string | { type: 'text'; text: string }[];
  };
  const user = (content: Message['content']): Message => ({
    role: 'user',
    content,
  });
  const expectedReply = `H5E CREATE ${runId}\n\n${'卡'.repeat(350)}\n\nH5E EDIT ${runId} ${'卡'.repeat(16_100)}`;
  const fixture = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('./managed-dingtalk-card-smoke.ts', import.meta.url),
      ),
      runId,
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    },
  );
  const closed = once(fixture, 'close');
  const lines = createInterface({ input: fixture.stdout });
  const stdout: string[] = [];
  lines.on('line', (line) => stdout.push(line));
  let stderr = '';
  fixture.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const text = 'private smoke text';
  const expectedDiagnostics: { label: string; matchCount: number }[] = [];
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    expect(value).toBeDefined();
    const { baseUrl } = JSON.parse(value) as { baseUrl: string };
    const complete = (messages: Message[]) =>
      fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages }),
        signal: AbortSignal.timeout(5_000),
      });
    const expectRejected = async (
      label: string,
      matchCount: number,
      messages: Message[],
    ) => {
      const response = await complete(messages);
      expect(response.status, label).toBe(500);
      expect(await response.json(), label).toEqual({
        error: {
          message: 'fake OpenAI server handler failed',
          type: 'server_error',
        },
      });
      expectedDiagnostics.push({ label, matchCount });
    };

    await expectRejected('envelope quoted by an assistant', 0, [
      { role: 'assistant', content: acceptedEnvelope },
      user(text),
    ]);
    await expectRejected('wrong DM marker', 0, [
      user(envelope(platformEventId, { text: 'H5E SMOKE wrongrun' })),
    ]);
    await expectRejected('wrong channel', 0, [
      user(
        envelope(platformEventId, { channelInstanceId: 'h5e-smoke-wrongrun' }),
      ),
    ]);
    await expectRejected('wrong event prefix', 0, [
      user(envelope('other:stream-event')),
    ]);
    await expectRejected('duplicate envelope', 2, [
      user(`${acceptedEnvelope}\n${acceptedEnvelope}`),
    ]);

    const matched = await complete([
      user(envelope('dingtalk:stale-event')),
      user([{ type: 'text', text: acceptedEnvelope }]),
      { role: 'assistant', content: envelope('dingtalk:quoted-event') },
    ]);
    expect(matched.status).toBe(200);
    expect(await matched.json()).toMatchObject({
      choices: [{ message: { content: expectedReply } }],
    });

    await expectRejected('another event after the first match', 1, [
      user(envelope('dingtalk:other-event')),
    ]);

    const retry = await complete([user(acceptedEnvelope)]);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      choices: [{ message: { content: expectedReply } }],
    });
  } finally {
    fixture.kill();
    await closed;
    lines.close();
  }
  expect(stdout.slice(1)).toEqual([JSON.stringify({ platformEventId })]);
  const diagnostics = stderr.trim().split('\n');
  for (const [index, { label, matchCount }] of expectedDiagnostics.entries()) {
    expect(diagnostics[index], label).toBe(
      JSON.stringify({
        reason: 'Unexpected DingTalk smoke envelope',
        matchCount,
      }),
    );
  }
  expect(diagnostics).toHaveLength(expectedDiagnostics.length);
  expect(stderr).not.toContain(text);
});
