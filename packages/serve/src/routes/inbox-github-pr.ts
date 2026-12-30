/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import express, {
  type Application,
  type Request,
  type Response,
} from 'express';
import {
  parseGitHubPrWebhook,
  type GitHubPrObservation,
} from '../inbox/github-pr-ingress.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import {
  checkWebhookRateLimit,
  createWebhookRateLimitMiddleware,
} from './channel-webhooks.js';

export const githubPrWebhookPath = '/channels/github/webhooks/pull_request';

export function checkInboxGitHubPrRateLimit(
  rateLimiter: Pick<RateLimiterInstance, 'checkRate'> | undefined,
  req: Request,
  res: Response,
): boolean {
  return checkWebhookRateLimit(rateLimiter, req, res);
}

const rawBody = express.raw({
  type: 'application/json',
  limit: '1mb',
  inflate: false,
});

function signed(raw: Buffer, signature: string, secret: string) {
  return (
    /^sha256=[0-9a-f]{64}$/.test(signature) &&
    timingSafeEqual(
      Buffer.from(signature.slice(7), 'hex'),
      createHmac('sha256', secret).update(raw).digest(),
    )
  );
}

export function authenticatePrWebhook(
  req: Request,
  res: Response,
  secret: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    rawBody(req, res, (error?: { status?: number }) => {
      if (error) res.sendStatus(error.status === 413 ? 413 : 400);
      else if (!Buffer.isBuffer(req.body)) res.sendStatus(415);
      else if (!signed(req.body, req.get('X-Hub-Signature-256') ?? '', secret))
        res.sendStatus(401);
      else return resolve(true);
      resolve(false);
    });
  });
}

export function registerInboxGitHubPrRoutes(
  app: Application,
  {
    secret,
    webhook,
    rateLimiter,
  }: {
    secret: string;
    webhook: (event: GitHubPrObservation) => Promise<boolean>;
    rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  },
): void {
  if (!secret.trim()) throw new Error('GitHub webhook secret required');
  app.post(
    githubPrWebhookPath,
    ...(rateLimiter ? [createWebhookRateLimitMiddleware({ rateLimiter })] : []),
    async (req: Request, res: Response) => {
      if (!(await authenticatePrWebhook(req, res, secret))) return;
      const raw: Buffer = req.body;
      if (req.get('X-GitHub-Event') !== 'pull_request')
        return res.sendStatus(400);
      const event = parseGitHubPrWebhook(
        raw,
        req.get('X-GitHub-Delivery') ?? '',
      );
      if (!event) return res.sendStatus(400);
      try {
        return res.sendStatus((await webhook(event)) ? 202 : 403);
      } catch {
        return res.sendStatus(503);
      }
    },
  );
}
