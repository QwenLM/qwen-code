/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import express, {
  type Application,
  type ErrorRequestHandler,
  type Request,
  type Response,
} from 'express';
import {
  parseGitHubPrWebhook,
  type GitHubPrObservation,
} from '../inbox/github-pr-ingress.js';

export function registerInboxGitHubPrRoutes(
  app: Application,
  {
    secret,
    webhook,
  }: {
    secret: string;
    webhook: (event: GitHubPrObservation) => Promise<boolean>;
  },
): void {
  if (!secret.trim()) throw new Error('GitHub webhook secret required');
  const rejectBody: ErrorRequestHandler = (error, _req, res, _next) => {
    res.sendStatus(error.status === 413 ? 413 : 400);
  };
  app.post(
    '/channels/github/webhooks/pull_request',
    express.raw({ type: 'application/json', limit: '1mb', inflate: false }),
    rejectBody,
    async (req: Request, res: Response) => {
      const raw: unknown = req.body;
      if (!Buffer.isBuffer(raw)) return res.sendStatus(415);
      const signature = req.get('X-Hub-Signature-256') ?? '';
      if (
        !/^sha256=[0-9a-f]{64}$/.test(signature) ||
        !timingSafeEqual(
          Buffer.from(signature.slice(7), 'hex'),
          createHmac('sha256', secret).update(raw).digest(),
        )
      )
        return res.sendStatus(401);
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
