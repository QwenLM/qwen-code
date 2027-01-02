/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  InboxSkillDraftError,
  type InboxSkillDraftService,
} from '../inbox/skill-draft-service.js';

export const INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE =
  '/daemon/inbox/agent/learning/skills';

export interface InboxAgentLearningSkillsRouteDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  service: InboxSkillDraftService;
}

function sendError(res: Parameters<RequestHandler>[1], error: unknown): void {
  if (error instanceof InboxSkillDraftError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.blockedReason ? { blockedReason: error.blockedReason } : {}),
    });
    return;
  }
  res.status(503).json({ error: 'Inbox skills unavailable' });
}

// Process-global learning skill routes: primary daemon credential + strict
// CSRF/origin gate + Cache-Control: no-store on every response. Live local
// workspace authorization, symlink containment, and drift guards run per call.
export function registerInboxAgentLearningSkillsRoutes(
  app: IRouter,
  deps: InboxAgentLearningSkillsRouteDeps,
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);

  const gates: RequestHandler[] = [
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.strictGate,
    (req, res, next) => {
      if (authorized(req)) next();
      else
        res.status(403).json({ error: 'Primary daemon credential required' });
    },
  ];

  app.get(INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE, ...gates, (req, res) => {
    const keys = Object.keys(req.query);
    if (keys.some((key) => key !== 'workspaceId')) {
      res.status(400).json({
        error: 'Unexpected query parameter',
        code: 'invalid_request',
      });
      return;
    }
    const workspaceId = req.query['workspaceId'];
    if (typeof workspaceId !== 'string') {
      res.status(400).json({
        error: 'workspaceId query parameter is required',
        code: 'invalid_request',
      });
      return;
    }
    try {
      res.json(deps.service.list(workspaceId));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    `${INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE}/install`,
    ...gates,
    (req, res) => {
      try {
        res.json(deps.service.install(req.body));
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    `${INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE}/uninstall`,
    ...gates,
    (req, res) => {
      try {
        res.json(deps.service.uninstall(req.body));
      } catch (error) {
        sendError(res, error);
      }
    },
  );
}
