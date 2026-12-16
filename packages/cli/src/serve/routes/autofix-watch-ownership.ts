/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { z } from 'zod';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import {
  AutofixOwnershipConflict,
  disableAutofixWatch,
  registerAutofixWatch,
} from '../server/autofix-watch-ownership.js';
import {
  parseAutofixPrUrl,
  type RegisterAutofixPrSessionStartRoutesDeps,
} from './autofix-pr-session-start.js';
import { requireSessionRuntime } from './session-runtime.js';
import {
  requireTrustedWorkspaceRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';

const schema = z
  .object({
    action: z.enum(['register', 'disable']),
    prUrl: z.string().max(2048),
    task: z.string().regex(/^[0-9a-f]{12}$/),
    autonomous: z.boolean().optional(),
  })
  .strict();

export function registerAutofixWatchOwnershipRoute(
  app: Application,
  {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
  }: RegisterAutofixPrSessionStartRoutesDeps,
) {
  const path = '/sessions/:sessionId/autofix-pr/ownership';
  app.post(path, mutate({ strict: true }), async (req, res) => {
    const route = `POST ${path}`;
    const sessionId = req.params['sessionId'];
    const body = schema.safeParse(req.body);
    if (
      typeof sessionId !== 'string' ||
      !isValidSessionId(sessionId) ||
      !body.success ||
      !parseAutofixPrUrl(body.data.prUrl)
    ) {
      res.status(400).json({
        error: 'Invalid watch registration',
        code: 'invalid_watch_owner',
      });
      return;
    }
    const runtime = requireSessionRuntime({
      sessionId,
      route,
      res,
      workspaceRegistry,
    });
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    const update =
      body.data.action === 'register'
        ? registerAutofixWatch
        : disableAutofixWatch;
    try {
      await archiveCoordinator.runSharedMany([sessionId], () =>
        update({ ...body.data, workspaceRegistry, runtime, sessionId }),
      );
      res.json({
        ok: true,
        workspaceId: runtime.workspaceId,
        sessionId,
        task: body.data.task,
      });
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      if (error instanceof AutofixOwnershipConflict) {
        res
          .status(409)
          .json({ error: error.message, code: 'watch_owner_conflict' });
        return;
      }
      sendBridgeError(res, error, { route, sessionId });
    }
  });
}
