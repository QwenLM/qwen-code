/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, expect, it, vi } from 'vitest';
import {
  fetchSubscriptionInference,
  SUBSCRIPTION_IMAGE_URL,
} from './subscription-request.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from './oauth-config.js';

const session = vi.hoisted(() => ({
  getIdentity: vi.fn(),
  getAccessToken: vi.fn(),
}));
vi.mock('./subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getIdentity = session.getIdentity;
    getAccessToken = session.getAccessToken;
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  session.getIdentity.mockReturnValue('account-a');
  session.getAccessToken.mockResolvedValue('account-token');
});

it.each(['chat', 'image', 'voice'] as const)(
  'sends %s only to the fixed gateway with the account token',
  async (kind) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
    await fetchSubscriptionInference(
      kind,
      {
        method: 'POST',
        body: '{"model":"selected"}',
        headers: { Authorization: 'Bearer wrong-provider' },
      },
      fetchFn,
    );
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(
      kind === 'image'
        ? SUBSCRIPTION_IMAGE_URL
        : `${QWEN_SUBSCRIPTION_BASE_URL}/chat/completions`,
    );
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer account-token',
    );
    expect(init?.redirect).toBe('error');
  },
);

it('refreshes a rejected token once and replays the same request', async () => {
  session.getAccessToken
    .mockResolvedValueOnce('expired')
    .mockResolvedValueOnce('fresh');
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('{}', { status: 401 }))
    .mockResolvedValueOnce(new Response('{}'));
  await fetchSubscriptionInference(
    'image',
    { method: 'POST', body: 'same' },
    fetchFn,
  );
  expect(session.getAccessToken).toHaveBeenLastCalledWith(undefined, 'expired');
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(fetchFn.mock.calls[1]?.[1]?.body).toBe('same');
});

it('does not retry quota errors and preserves retry timing', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        error: { code: 'rate_limit_exceeded', message: 'Try later' },
      }),
      { status: 429, headers: { 'Retry-After': '60' } },
    ),
  );
  await expect(
    fetchSubscriptionInference('chat', {}, fetchFn),
  ).rejects.toMatchObject({
    code: 'rate_limit_exceeded',
    status: 429,
    retryAfterMs: 60_000,
  });
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it('does not retry an ambiguous image network failure', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error('connection lost'));
  await expect(
    fetchSubscriptionInference('image', {}, fetchFn),
  ).rejects.toThrow('connection lost');
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it('reports no voice only for a voice HTTP 400 with an empty JSON object', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(' { } ', { status: 400 }));
  await expect(
    fetchSubscriptionInference('voice', {}, fetchFn),
  ).rejects.toMatchObject({
    code: 'no_voice_detected',
    status: 400,
    message: 'No voice detected. Please start speaking',
  });
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it.each([
  ['chat', 400, '{}'],
  ['image', 400, '{}'],
  ['voice', 500, '{}'],
  ['voice', 400, ''],
  ['voice', 400, 'null'],
  ['voice', 400, '[]'],
  ['voice', 400, '{"unknown":true}'],
] as const)(
  'preserves errors for %s HTTP %s with body %s',
  async (kind, status, body) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { status }));
    await expect(
      fetchSubscriptionInference(kind, {}, fetchFn),
    ).rejects.toMatchObject({
      code: 'request_failed',
      status,
      message: `Qwen request failed (HTTP ${status}).`,
    });
  },
);

it('preserves a descriptive voice HTTP 400 error', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json(
      {
        error: { code: 'invalid_model', message: 'Model is not available' },
      },
      { status: 400 },
    ),
  );
  await expect(
    fetchSubscriptionInference('voice', {}, fetchFn),
  ).rejects.toMatchObject({
    code: 'invalid_model',
    message: 'Model is not available',
  });
});

it('does not replay a request under a different account', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
    session.getIdentity.mockReturnValue('account-b');
    return new Response('{}', { status: 401 });
  });
  await expect(
    fetchSubscriptionInference('chat', {}, fetchFn),
  ).rejects.toMatchObject({ code: 'session_changed' });
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it('does not make a request when signed out', async () => {
  session.getIdentity.mockReturnValue(undefined);
  const fetchFn = vi.fn<typeof fetch>();
  await expect(
    fetchSubscriptionInference('image', {}, fetchFn),
  ).rejects.toThrow('/auth');
  expect(fetchFn).not.toHaveBeenCalled();
});

it('refreshes video queries only for the original login and restricts the task path', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({}));
  const query = { identity: 'account-a', video: { taskId: 'task:1' } };
  await fetchSubscriptionInference(query, {}, fetchFn);
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(fetchFn.mock.calls[1]?.[0]).toBe(
    'https://api.qwen.ai/api/v1/tasks/task%3A1',
  );
  expect(session.getAccessToken).toHaveBeenLastCalledWith(
    undefined,
    'account-token',
  );
  await expect(
    fetchSubscriptionInference(
      { ...query, video: { taskId: '../uploads' } },
      {},
      fetchFn,
    ),
  ).rejects.toThrow();
  session.getIdentity.mockReturnValue('account-b');
  await expect(
    fetchSubscriptionInference(query, {}, fetchFn),
  ).rejects.toMatchObject({ code: 'session_changed' });
  expect(fetchFn).toHaveBeenCalledTimes(2);
});
it('does not replay billable video creation on 401', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 401 }));
  await expect(
    fetchSubscriptionInference(
      { identity: 'account-a', video: 'create' },
      { method: 'POST' },
      fetchFn,
    ),
  ).rejects.toMatchObject({ status: 401 });
  expect(fetchFn).toHaveBeenCalledTimes(1);
});
