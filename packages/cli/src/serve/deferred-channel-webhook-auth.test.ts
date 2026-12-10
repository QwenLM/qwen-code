/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  createDeferredChannelWebhookAuth,
  isChannelWebhookRequest,
  type ChannelWebhookConfigRuntime,
} from './deferred-channel-webhook-auth.js';

function createMockRequest(
  path: string,
  secret?: string,
  method = 'POST',
): Request {
  return {
    method,
    path,
    get: (name: string) =>
      name.toLowerCase() === 'x-qwen-webhook-secret' ? secret : undefined,
  } as unknown as Request;
}

function createMockResponse() {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const res = {
    headersSent: false,
    writableEnded: false,
    status,
  } as unknown as Response;
  return { res, status, json };
}

describe('deferred-channel-webhook-auth', () => {
  it('recognizes channel webhook POST routes only', () => {
    expect(
      isChannelWebhookRequest(
        createMockRequest('/channels/dingtalk/webhooks/github-ci'),
      ),
    ).toBe(true);
    expect(
      isChannelWebhookRequest(
        createMockRequest('/channels/dingtalk/webhooks/github-ci/'),
      ),
    ).toBe(true);
    expect(
      isChannelWebhookRequest(
        createMockRequest('/channels/dingtalk/webhooks/github-ci', '', 'GET'),
      ),
    ).toBe(false);
    expect(isChannelWebhookRequest(createMockRequest('/health'))).toBe(false);
  });

  it('defers loading webhook runtime until a valid webhook path arrives and rejects invalid paths without loading', async () => {
    const loadRuntime = vi.fn<() => Promise<ChannelWebhookConfigRuntime>>();
    const daemonLog = { warn: vi.fn() };
    const auth = createDeferredChannelWebhookAuth(
      () => ({ workspaceCwd: '/tmp/ws' }),
      loadRuntime,
      daemonLog,
    );

    expect(loadRuntime).not.toHaveBeenCalled();

    const invalidResp = createMockResponse();
    await expect(
      auth(
        createMockRequest('/channels/dingtalk/webhooks/%E0%A4%A', 'secret'),
        invalidResp.res,
      ),
    ).resolves.toBe(false);
    expect(loadRuntime).not.toHaveBeenCalled();
    expect(invalidResp.status).toHaveBeenCalledWith(401);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'deferred webhook auth failed',
      expect.objectContaining({ reason: 'invalid webhook path' }),
    );
  });

  it('loads runtime on demand, accepts matching secret, and fails closed on mismatch or loader error', async () => {
    const runtime: ChannelWebhookConfigRuntime = {
      loadChannelsConfig: vi.fn().mockReturnValue({
        dingtalk: { webhooks: {} },
      }),
      parseChannelWebhookConfig: vi.fn().mockReturnValue({
        sources: { 'github-ci': { secret: 'expected-secret' } },
      }),
    };
    const loadRuntime = vi.fn().mockResolvedValue(runtime);
    const daemonLog = { warn: vi.fn() };
    const auth = createDeferredChannelWebhookAuth(
      () => ({ workspaceCwd: '/tmp/ws' }),
      loadRuntime,
      daemonLog,
    );

    const okResp = createMockResponse();
    await expect(
      auth(
        createMockRequest(
          '/channels/dingtalk/webhooks/github-ci',
          'expected-secret',
        ),
        okResp.res,
      ),
    ).resolves.toBe(true);
    expect(loadRuntime).toHaveBeenCalledTimes(1);
    expect(okResp.status).not.toHaveBeenCalled();

    const badResp = createMockResponse();
    await expect(
      auth(
        createMockRequest(
          '/channels/dingtalk/webhooks/github-ci',
          'wrong-secret',
        ),
        badResp.res,
      ),
    ).resolves.toBe(false);
    expect(badResp.status).toHaveBeenCalledWith(401);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'deferred webhook auth failed',
      expect.objectContaining({ reason: 'secret mismatch' }),
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const failingAuth = createDeferredChannelWebhookAuth(
        () => ({ workspaceCwd: '/tmp/ws' }),
        vi.fn().mockRejectedValue(new Error('runtime import failed')),
        daemonLog,
      );
      const errResp = createMockResponse();
      await expect(
        failingAuth(
          createMockRequest(
            '/channels/dingtalk/webhooks/github-ci',
            'expected-secret',
          ),
          errResp.res,
        ),
      ).resolves.toBe(false);
      expect(errResp.status).toHaveBeenCalledWith(401);
      expect(
        stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(''),
      ).toContain('runtime import failed');
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
