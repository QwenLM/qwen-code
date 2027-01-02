/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import type { DaemonLogger } from './daemon-logger.js';
import {
  getRateLimiter,
  setRateLimiter,
  type RateLimiterInstance,
} from './rate-limit.js';
import { installRateLimiter } from './server/rate-limiter-setup.js';
import type { ChannelWebhookConfigSource, ServeOptions } from './types.js';

export type ChannelWebhookConfigRuntime = {
  loadChannelsConfig: typeof import('./support/commands/channel/runtime.js').loadChannelsConfig;
  parseChannelWebhookConfig: typeof import('./support/commands/channel/config-utils.js').parseChannelWebhookConfig;
};

export type DeferredChannelWebhookAuthenticator = (
  req: Request,
  res: Response,
) => Promise<boolean>;

let channelWebhookConfigRuntimePromise:
  | Promise<ChannelWebhookConfigRuntime>
  | undefined;

export function loadChannelWebhookConfigRuntime(): Promise<ChannelWebhookConfigRuntime> {
  channelWebhookConfigRuntimePromise ??= Promise.all([
    import('./support/commands/channel/runtime.js'),
    import('./support/commands/channel/config-utils.js'),
  ])
    .then(([channelRuntime, configUtils]) => ({
      loadChannelsConfig: channelRuntime.loadChannelsConfig,
      parseChannelWebhookConfig: configUtils.parseChannelWebhookConfig,
    }))
    .catch((err: unknown) => {
      channelWebhookConfigRuntimePromise = undefined;
      throw err;
    });
  return channelWebhookConfigRuntimePromise;
}

export function isChannelWebhookRequest(req: Request): boolean {
  return (
    req.method === 'POST' &&
    /^\/channels\/[^/]+\/webhooks\/[^/]+\/?$/u.test(req.path)
  );
}

export function createDeferredServeWebhookAuth(options: {
  bootstrapApp: Application;
  opts: ServeOptions;
  daemonLog: Pick<DaemonLogger, 'warn'>;
  resolveSource: (channelName: string) => ChannelWebhookConfigSource;
  loadRuntime: () => Promise<ChannelWebhookConfigRuntime>;
  inbox: { settings: unknown; env: Readonly<NodeJS.ProcessEnv> };
}): DeferredChannelWebhookAuthenticator {
  let rateLimiter = options.opts.rateLimit
    ? getRateLimiter(options.bootstrapApp)
    : undefined;
  if (options.opts.rateLimit && !rateLimiter) {
    rateLimiter = installRateLimiter(
      options.bootstrapApp,
      options.opts,
      options.daemonLog,
      { mount: false },
    );
    if (rateLimiter) setRateLimiter(options.bootstrapApp, rateLimiter);
  }
  return createDeferredChannelWebhookAuth(
    options.resolveSource,
    options.loadRuntime,
    options.daemonLog,
    {
      ...options.inbox,
      ...(rateLimiter ? { rateLimiter } : {}),
    },
  );
}

export function createDeferredChannelWebhookAuth(
  resolveSource: (channelName: string) => ChannelWebhookConfigSource,
  loadRuntime: () => Promise<ChannelWebhookConfigRuntime>,
  daemonLog: Pick<DaemonLogger, 'warn'>,
  inbox?: {
    settings: unknown;
    env: Readonly<NodeJS.ProcessEnv>;
    rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  },
): DeferredChannelWebhookAuthenticator {
  return async (req, res) => {
    if (inbox && inbox.settings !== undefined) {
      const {
        authenticatePrWebhook,
        checkInboxGitHubPrRateLimit,
        githubPrWebhookPath,
      } = await import('./routes/inbox-github-pr.js');
      if (req.path.replace(/\/$/, '') === githubPrWebhookPath) {
        if (!checkInboxGitHubPrRateLimit(inbox.rateLimiter, req, res))
          return false;
        let secret: string | undefined;
        try {
          const { readPrWebhookSecret } = await import(
            './inbox/github-pr-daemon.js'
          );
          secret = await readPrWebhookSecret(inbox.settings, inbox.env);
        } catch {
          daemonLog.warn('deferred webhook auth failed', {
            channelName: 'github',
            source: 'pull_request',
            reason: 'PR operator file unavailable',
          });
        }
        if (secret) return authenticatePrWebhook(req, res, secret);
      }
    }
    const match = /^\/channels\/([^/]+)\/webhooks\/([^/]+)\/?$/u.exec(req.path);
    const channelName = decodeDeferredWebhookPathSegment(match?.[1]);
    const source = decodeDeferredWebhookPathSegment(match?.[2]);
    if (!channelName || !source) {
      daemonLog.warn('deferred webhook auth failed', {
        channelName: channelName ?? 'unknown',
        source: source ?? 'unknown',
        reason: 'invalid webhook path',
      });
      res.status(401).json({ error: 'Invalid webhook secret' });
      return false;
    }

    const configSource = resolveSource(channelName);
    const secret = await readDeferredWebhookSecret(
      loadRuntime,
      configSource.workspaceCwd,
      channelName,
      source,
      configSource.env,
    );
    if (!matchesWebhookSecret(req.get('x-qwen-webhook-secret'), secret)) {
      daemonLog.warn('deferred webhook auth failed', {
        channelName,
        source,
        reason: secret ? 'secret mismatch' : 'source not configured',
      });
      if (!res.headersSent && !res.writableEnded) {
        res.status(401).json({ error: 'Invalid webhook secret' });
      }
      return false;
    }

    return true;
  };
}

function decodeDeferredWebhookPathSegment(
  segment: string | undefined,
): string | undefined {
  if (segment === undefined) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

async function readDeferredWebhookSecret(
  loadRuntime: () => Promise<ChannelWebhookConfigRuntime>,
  workspace: string,
  channelName: string,
  source: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  try {
    const runtime = await loadRuntime();
    const rawConfig = runtime.loadChannelsConfig(workspace)[channelName];
    if (typeof rawConfig !== 'object' || rawConfig === null) {
      return undefined;
    }
    return runtime.parseChannelWebhookConfig(
      channelName,
      rawConfig as Record<string, unknown>,
      env,
    )?.sources[source]?.secret;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    writeStderrLine(
      `[webhook-secret] failed to read deferred webhook secret for ${sanitizeLogText(channelName, 128)}/${sanitizeLogText(source, 128)}: ${sanitizeLogText(reason, 512)}`,
    );
    return undefined;
  }
}

function matchesWebhookSecret(
  candidate: string | undefined,
  expected: string | undefined,
): boolean {
  if (
    typeof candidate !== 'string' ||
    typeof expected !== 'string' ||
    expected.length === 0
  ) {
    return false;
  }

  const expectedDigest = createHash('sha256').update(expected).digest();
  const candidateDigest = createHash('sha256').update(candidate).digest();
  return timingSafeEqual(expectedDigest, candidateDigest);
}
