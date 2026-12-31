/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDeferredChannelWebhookAuth,
  createDeferredServeWebhookAuth,
  isChannelWebhookRequest,
  type ChannelWebhookConfigRuntime,
} from './deferred-channel-webhook-auth.js';
import { disposeRateLimiters } from './rate-limit.js';
import type { ServeOptions } from './types.js';

const PR_WEBHOOK_PATH = '/channels/github/webhooks/pull_request';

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
  options: { signature?: string; body?: Buffer } = {},
): Request {
  const headers: Record<string, string | undefined> = {
    'x-qwen-webhook-secret': secret,
    'x-hub-signature-256': options.signature,
  };
  return {
    method,
    path,
    ip: '127.0.0.1',
    complete: true,
    readable: false,
    body: options.body ?? Buffer.alloc(0),
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

function createMockResponse(
  flags: { headersSent?: boolean; writableEnded?: boolean } = {},
) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const sendStatus = vi.fn();
  const res = {
    headersSent: flags.headersSent ?? false,
    writableEnded: flags.writableEnded ?? false,
    status,
    sendStatus,
  } as unknown as Response;
  return { res, status, json, sendStatus };
}

async function createOperatorHome() {
  const home = await mkdtemp(join(tmpdir(), 'pr-webhook-auth-'));
  const secret = 's'.repeat(64);
  await writeFile(
    join(home, 'github-pr-operator.json'),
    JSON.stringify({
      secret,
      image: `sha256:${'a'.repeat(64)}`,
      bundleDir: '/bundle',
      flashCatalog: {},
    }),
    { mode: 0o600 },
  );
  return { home, secret };
}

function signedPrRequest(secret: string, body: Buffer, signature?: string) {
  return createMockRequest(PR_WEBHOOK_PATH, undefined, 'POST', {
    signature:
      signature ??
      `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    body,
  });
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
    expect(daemonLog.warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'installs and applies the cold pre-auth limiter through the serve wrapper',
    async () => {
      const { home, secret } = await createOperatorHome();
      const bootstrapApp = { locals: {} } as unknown as Application;
      try {
        const loadRuntime = vi.fn<() => Promise<ChannelWebhookConfigRuntime>>();
        const daemonLog = { warn: vi.fn() };
        const auth = createDeferredServeWebhookAuth({
          bootstrapApp,
          opts: {
            hostname: '127.0.0.1',
            port: 4170,
            mode: 'http-bridge',
            rateLimit: true,
            rateLimitMutation: 1,
          } as ServeOptions,
          daemonLog,
          resolveSource: () => ({ workspaceCwd: home }),
          loadRuntime,
          inbox: {
            settings: { githubPrTasks: { enabled: true } },
            env: { QWEN_HOME: home },
          },
        });
        const body = Buffer.from('{"action":"synchronize"}');
        const first = createMockResponse();
        await expect(
          auth(signedPrRequest(secret, body), first.res),
        ).resolves.toBe(true);
        expect(first.sendStatus).not.toHaveBeenCalled();
        const second = createMockResponse();
        await expect(
          auth(signedPrRequest(secret, body), second.res),
        ).resolves.toBe(false);
        expect(second.status).toHaveBeenCalledWith(429);
        expect(loadRuntime).not.toHaveBeenCalled();
        expect(daemonLog.warn).not.toHaveBeenCalledWith(
          'deferred webhook auth failed',
          expect.anything(),
        );
      } finally {
        disposeRateLimiters([bootstrapApp]);
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts a valid HMAC PR delivery in the deferred gate',
    async () => {
      const { home, secret } = await createOperatorHome();
      try {
        const loadRuntime = vi.fn<() => Promise<ChannelWebhookConfigRuntime>>();
        const daemonLog = { warn: vi.fn() };
        const auth = createDeferredChannelWebhookAuth(
          () => ({ workspaceCwd: home }),
          loadRuntime,
          daemonLog,
          {
            settings: { githubPrTasks: { enabled: true } },
            env: { QWEN_HOME: home },
          },
        );
        const response = createMockResponse();
        await expect(
          auth(
            signedPrRequest(secret, Buffer.from('{"action":"synchronize"}')),
            response.res,
          ),
        ).resolves.toBe(true);
        expect(loadRuntime).not.toHaveBeenCalled();
        expect(response.status).not.toHaveBeenCalled();
        expect(response.sendStatus).not.toHaveBeenCalled();
        expect(daemonLog.warn).not.toHaveBeenCalled();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a wrong PR signature in the deferred gate without the generic path',
    async () => {
      const { home, secret } = await createOperatorHome();
      try {
        const loadRuntime = vi.fn<() => Promise<ChannelWebhookConfigRuntime>>();
        const daemonLog = { warn: vi.fn() };
        const auth = createDeferredChannelWebhookAuth(
          () => ({ workspaceCwd: home }),
          loadRuntime,
          daemonLog,
          {
            settings: { githubPrTasks: { enabled: true } },
            env: { QWEN_HOME: home },
          },
        );
        const response = createMockResponse();
        await expect(
          auth(
            signedPrRequest(
              secret,
              Buffer.from('{"action":"synchronize"}'),
              `sha256=${'0'.repeat(64)}`,
            ),
            response.res,
          ),
        ).resolves.toBe(false);
        expect(response.sendStatus).toHaveBeenCalledWith(401);
        expect(response.status).not.toHaveBeenCalled();
        expect(response.json).not.toHaveBeenCalled();
        expect(loadRuntime).not.toHaveBeenCalled();
        expect(daemonLog.warn).not.toHaveBeenCalled();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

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
