/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
} from '../inbox/agent-settings.js';

export function registerInboxAgentSettingsRoutes(
  app: IRouter,
  deps: {
    runtimeToken?: string;
    strictGate: RequestHandler;
    service: InboxAgentSettingsService;
  },
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const handle: RequestHandler = (req, res) => {
    if (!authorized(req)) {
      res.status(403).json({ error: 'Primary daemon credential required' });
      return;
    }
    try {
      res.json(
        req.method === 'PATCH'
          ? deps.service.update(req.body)
          : deps.service.current(),
      );
    } catch (error) {
      if (error instanceof InboxAgentSettingsError) {
        res
          .status(error.status)
          .json({ error: error.message, revision: error.revision });
      } else {
        res.status(503).json({ error: 'Inbox Agent settings unavailable' });
      }
    }
  };
  app
    .route('/daemon/inbox/agent/settings')
    .get(noStore, deps.strictGate, handle)
    .patch(noStore, deps.strictGate, handle);
}
