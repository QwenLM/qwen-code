/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDeferredChannelWebhookAuth,
  isChannelWebhookRequest,
  type ChannelWebhookConfigRuntime,
} from './deferred-channel-webhook-auth.js';

vi.mock('./inbox/github-pr-service.js', () => ({
  startGitHubPrService: vi.fn(),
}));

vi.mock('./inbox/github-pr-isolation.js', async () => {
  const { z } = await import('zod');
  return {
    dockerPrIsolation: () => ({}),
    commitOid: z.string(),
  };
});

function createMockRequest(
  path: string,
  secret?: string,
  method = 'POST',
): Request {
  return {
    method,
    path,
    ip: '127.0.0.1',
    get: (name: string) =>
      name.toLowerCase() === 'x-qwen-webhook-secret' ? secret : undefined,
  } as unknown as Request;
}

function createMockResponse(
  flags: { headersSent?: boolean; writableEnded?: boolean } = {},
) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const res = {
    headersSent: flags.headersSent ?? false,
    writableEnded: flags.writableEnded ?? false,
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

  it('applies the pre-auth mutation limiter before reading the PR operator file', async () => {
    const checkRate = vi.fn(() => false);
    const daemonLog = { warn: vi.fn() };
    const auth = createDeferredChannelWebhookAuth(
      () => ({ workspaceCwd: '/tmp/ws' }),
      vi.fn(),
      daemonLog,
      {
        settings: { githubPrTasks: { enabled: true } },
        env: { QWEN_HOME: '/missing' },
        rateLimiter: { checkRate },
      },
    );
    const failed = createMockResponse();
    await expect(
      auth(
        createMockRequest('/channels/github/webhooks/pull_request'),
        failed.res,
      ),
    ).resolves.toBe(false);
    expect(checkRate).toHaveBeenCalledWith(
      'webhook:preauth:127.0.0.1',
      'mutation',
    );
    expect(failed.status).toHaveBeenCalledWith(429);
    expect(failed.json).toHaveBeenCalledWith({
      error: 'Rate limit exceeded',
      code: 'rate_limit_exceeded',
      tier: 'mutation',
    });
  });

  it('fails closed with 401 when the PR operator file is unavailable', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pr-webhook-auth-'));
    try {
      const daemonLog = { warn: vi.fn() };
      const auth = createDeferredChannelWebhookAuth(
        () => ({ workspaceCwd: home }),
        vi.fn().mockResolvedValue({
          loadChannelsConfig: () => ({ github: { webhooks: {} } }),
          parseChannelWebhookConfig: () => ({ sources: {} }),
        }),
        daemonLog,
        {
          settings: { githubPrTasks: { enabled: true } },
          env: { QWEN_HOME: home },
        },
      );
      const failed = createMockResponse();
      await expect(
        auth(
          createMockRequest('/channels/github/webhooks/pull_request'),
          failed.res,
        ),
      ).resolves.toBe(false);
      expect(failed.status).toHaveBeenCalledWith(401);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'deferred webhook auth failed',
        expect.objectContaining({ reason: 'PR operator file unavailable' }),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // The 401 write happens after an await, so a response already committed by
  // someone else must be left alone instead of throwing ERR_HTTP_HEADERS_SENT.
  it.each([
    ['headersSent', { headersSent: true }],
    ['writableEnded', { writableEnded: true }],
  ])(
    'drops the 401 silently when the response is already committed (%s)',
    async (_label, flags) => {
      const auth = createDeferredChannelWebhookAuth(
        () => ({ workspaceCwd: '/tmp/ws' }),
        vi.fn().mockResolvedValue({
          loadChannelsConfig: () => ({ dingtalk: {} }),
          parseChannelWebhookConfig: () => ({
            sources: { 'github-ci': { secret: 'expected-secret' } },
          }),
        }),
        { warn: vi.fn() },
      );
      const committed = createMockResponse(flags);

      await expect(
        auth(
          createMockRequest(
            '/channels/dingtalk/webhooks/github-ci',
            'wrong-secret',
          ),
          committed.res,
        ),
      ).resolves.toBe(false);
      expect(committed.status).not.toHaveBeenCalled();
      expect(committed.json).not.toHaveBeenCalled();
    },
  );
});

describe('loadChannelWebhookConfigRuntime', () => {
  afterEach(() => {
    vi.doUnmock('./support/commands/channel/runtime.js');
    vi.doUnmock('./support/commands/channel/config-utils.js');
    vi.resetModules();
  });

  it('clears a rejected load so a later webhook retries instead of pinning the failure', async () => {
    let attempts = 0;
    vi.resetModules();
    vi.doMock('./support/commands/channel/runtime.js', () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk missing');
      return { loadChannelsConfig: () => ({ dingtalk: {} }) };
    });
    vi.doMock('./support/commands/channel/config-utils.js', () => ({
      parseChannelWebhookConfig: () => ({ sources: {} }),
    }));
    const { loadChannelWebhookConfigRuntime: load } = await import(
      './deferred-channel-webhook-auth.js'
    );

    // vitest wraps a throwing mock factory, so pin the retry rather than the
    // wrapper's message.
    await expect(load()).rejects.toThrow();
    expect(attempts).toBe(1);

    const runtime = await load();
    expect(typeof runtime.loadChannelsConfig).toBe('function');
    expect(typeof runtime.parseChannelWebhookConfig).toBe('function');
    expect(attempts).toBe(2);
  });

  it('shares one in-flight load across concurrent callers', async () => {
    let attempts = 0;
    vi.resetModules();
    vi.doMock('./support/commands/channel/runtime.js', () => {
      attempts += 1;
      return { loadChannelsConfig: () => ({}) };
    });
    vi.doMock('./support/commands/channel/config-utils.js', () => ({
      parseChannelWebhookConfig: () => ({ sources: {} }),
    }));
    const { loadChannelWebhookConfigRuntime: load } = await import(
      './deferred-channel-webhook-auth.js'
    );

    const [first, second] = await Promise.all([load(), load()]);

    expect(first).toBe(second);
    expect(attempts).toBe(1);
  });
});
