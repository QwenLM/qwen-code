/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  InboxManageError,
  type InboxManageAgent,
} from '../inbox/manage-agent.js';

export const INBOX_AGENT_MANAGE_ROUTE_BASE = '/daemon/inbox/agent/manage';
export const DEFAULT_INBOX_MANAGE_TIMEOUT_MS = 60_000;

export interface InboxAgentManageRouteDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  service: Pick<
    InboxManageAgent,
    | 'manage'
    | 'apply'
    | 'previewKnowledge'
    | 'saveKnowledge'
    | 'listKnowledge'
    | 'revokeKnowledge'
  >;
  timeoutMs?: number;
}

function sendError(res: Parameters<RequestHandler>[1], error: unknown) {
  if (error instanceof InboxManageError && error.status !== 503) {
    res.status(error.status).json({ error: error.message });
  } else {
    res.status(503).json({ error: 'Inbox management unavailable' });
  }
}

// Process-global management routes: primary daemon credential + strict CSRF/origin
// gate + Cache-Control: no-store on every response. Individual mutations enforce
// live workspace authorization, no-escalation invariants, and settingsRevision CAS.
export function registerInboxAgentManageRoutes(
  app: IRouter,
  deps: InboxAgentManageRouteDeps,
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const timeoutMs =
    typeof deps.timeoutMs === 'number' &&
    Number.isFinite(deps.timeoutMs) &&
    deps.timeoutMs >= 1
      ? Math.trunc(deps.timeoutMs)
      : DEFAULT_INBOX_MANAGE_TIMEOUT_MS;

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

  app.post(INBOX_AGENT_MANAGE_ROUTE_BASE, ...gates, async (req, res) => {
    const controller = new AbortController();
    const onClientAbort = () => {
      clearTimeout(timer);
      controller.abort();
    };
    req.once('aborted', onClientAbort);
    res.once('close', onClientAbort);
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.writableEnded && !res.destroyed) sendError(res, undefined);
    }, timeoutMs);

    try {
      const result = await deps.service.manage(req.body, controller.signal);
      if (!controller.signal.aborted) res.json(result);
    } catch (error) {
      if (!controller.signal.aborted) sendError(res, error);
    } finally {
      clearTimeout(timer);
      req.off('aborted', onClientAbort);
      res.off('close', onClientAbort);
    }
  });

  for (const [action, handle] of Object.entries({
    preview: deps.service.previewKnowledge,
    save: deps.service.saveKnowledge,
    list: deps.service.listKnowledge,
    revoke: deps.service.revokeKnowledge,
  })) {
    app.post(
      `${INBOX_AGENT_MANAGE_ROUTE_BASE}/knowledge/${action}`,
      ...gates,
      (req, res) => {
        try {
          res.json(handle(req.body));
        } catch (error) {
          sendError(res, error);
        }
      },
    );
  }

  app.post(`${INBOX_AGENT_MANAGE_ROUTE_BASE}/apply`, ...gates, (req, res) => {
    try {
      res.json(deps.service.apply(req.body));
    } catch (error) {
      sendError(res, error);
    }
  });
}
