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
import type { DaemonLogger } from '../daemon-logger.js';
import {
  classifyGitHubPrWebhook,
  deliveryIdSchema,
  type GitHubPrObservation,
} from '../inbox/github-pr-ingress.js';

/**
 * Registers the raw-body webhook route. Wiring must mount it ahead of app-wide
 * auth and JSON parsers and extend the deferred-runtime gate for this path.
 */
export function registerInboxGitHubPrRoutes(
  app: Application,
  {
    secret,
    webhook,
    daemonLog,
  }: {
    secret: string;
    webhook: (event: GitHubPrObservation) => Promise<boolean>;
    daemonLog?: Pick<DaemonLogger, 'warn'>;
  },
): void {
  if (!secret.trim()) throw new Error('GitHub webhook secret required');
  const warnRejected = (
    req: Request,
    status: number,
    outcome: string,
  ): void => {
    if (!daemonLog) return;
    const parsedDeliveryId = deliveryIdSchema.safeParse(
      req.get('X-GitHub-Delivery') ?? '',
    );
    daemonLog.warn('Inbox GitHub PR webhook rejected', {
      status,
      deliveryId: parsedDeliveryId.success
        ? parsedDeliveryId.data
        : '<invalid>',
      outcome,
    });
  };
  const rejectBody: ErrorRequestHandler = (error, req, res, _next) => {
    const status = error.status === 413 ? 413 : 400;
    warnRejected(req, status, 'body-rejected');
    res.sendStatus(status);
  };
  app.post(
    '/inbox/github/webhooks/pull_request',
    express.raw({ type: 'application/json', limit: '1mb', inflate: false }),
    rejectBody,
    async (req: Request, res: Response) => {
      const raw: unknown = req.body;
      if (!Buffer.isBuffer(raw)) {
        warnRejected(req, 415, 'unsupported-content-type');
        return res.sendStatus(415);
      }
      const signature = req.get('X-Hub-Signature-256') ?? '';
      // Independent of scheduled-task-webhooks.ts, which caps bodies at 256 KiB and uses stored task records.
      if (
        !/^sha256=[0-9a-f]{64}$/.test(signature) ||
        !timingSafeEqual(
          Buffer.from(signature.slice(7), 'hex'),
          createHmac('sha256', secret).update(raw).digest(),
        )
      ) {
        warnRejected(req, 401, 'invalid-signature');
        return res.sendStatus(401);
      }
      if (req.get('X-GitHub-Event') !== 'pull_request')
        return res.sendStatus(202);
      const parsed = classifyGitHubPrWebhook(
        raw,
        req.get('X-GitHub-Delivery') ?? '',
      );
      if (parsed.kind === 'ignored') return res.sendStatus(202);
      if (parsed.kind === 'invalid') {
        warnRejected(req, 400, 'invalid-payload');
        return res.sendStatus(400);
      }
      try {
        if (await webhook(parsed.event)) return res.sendStatus(202);
        warnRejected(req, 403, 'repository-not-allowed');
        return res.sendStatus(403);
      } catch {
        warnRejected(req, 503, 'webhook-failed');
        return res.sendStatus(503);
      }
    },
  );
}
