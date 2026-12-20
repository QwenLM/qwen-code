/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  DaemonCreatePromptLinkRequest,
  DaemonPromptLinkActor,
  DaemonPromptLinkEventRequest,
} from '@qwen-code/sdk/daemon';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import {
  isValidPromptLinkId,
  PromptLinkValidationError,
  type PromptLinkLookupFailureCode,
  type PromptLinkStore,
} from '../prompt-link-store.js';

export function resolvePromptLinkActor(req: Request): DaemonPromptLinkActor {
  const oauth = getRequestOAuthSession(req);
  if (oauth) {
    return {
      kind: 'oauth',
      providerId: oauth.providerId,
      subject: oauth.subject,
      displayName: oauth.displayName,
    };
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+\S/i.test(authHeader)) {
    return { kind: 'bearer' };
  }
  return { kind: 'local' };
}

export function parsePromptLinkSubmissionFields(
  body: Readonly<Record<string, unknown>>,
):
  | { ok: true; promptLinkId?: string; promptLinkEdited?: boolean }
  | { ok: false; error: string; code: string } {
  const rawId = body['promptLinkId'];
  if (rawId === undefined || rawId === null) {
    return { ok: true };
  }
  if (!isValidPromptLinkId(rawId)) {
    return {
      ok: false,
      error: '`promptLinkId` must be a valid prompt link identifier',
      code: 'invalid_prompt_link_id',
    };
  }
  const rawEdited = body['promptLinkEdited'];
  if (
    rawEdited !== undefined &&
    rawEdited !== null &&
    typeof rawEdited !== 'boolean'
  ) {
    return {
      ok: false,
      error: '`promptLinkEdited` must be a boolean',
      code: 'invalid_prompt_link_edited',
    };
  }
  return {
    ok: true,
    promptLinkId: rawId,
    ...(typeof rawEdited === 'boolean' ? { promptLinkEdited: rawEdited } : {}),
  };
}

export function preparePromptLinkSentRecorder(
  store: PromptLinkStore | undefined,
  req: Request,
  res: Response,
  body: Readonly<Record<string, unknown>>,
  sessionId: string,
  runtime: { workspaceId?: string; workspaceCwd: string },
  onWarn?: (message: string, detail?: Record<string, unknown>) => void,
): ((promptId?: string, dedupKey?: string) => void) | null {
  const fields = parsePromptLinkSubmissionFields(body);
  if (!fields.ok) {
    res.status(400).json({ error: fields.error, code: fields.code });
    return null;
  }
  let recorded = false;
  return (promptId?: string, dedupKey?: string) => {
    if (recorded || !store || !fields.promptLinkId) return;
    recorded = true;
    const actor = resolvePromptLinkActor(req);
    void store
      .recordSent({
        id: fields.promptLinkId,
        actor,
        sessionId,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        promptId,
        dedupKey,
        edited: fields.promptLinkEdited,
      })
      .catch((err: unknown) => {
        onWarn?.('failed to record prompt-link sent event', {
          promptLinkId: fields.promptLinkId,
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };
}

function sendLookupFailure(
  res: Response,
  failure: {
    code: PromptLinkLookupFailureCode;
    status?: string;
  },
): void {
  if (failure.code === 'prompt_link_not_found') {
    res.status(404).json({
      error: 'Prompt link not found',
      code: failure.code,
    });
    return;
  }
  const messages: Record<
    Exclude<PromptLinkLookupFailureCode, 'prompt_link_not_found'>,
    string
  > = {
    prompt_link_revoked: 'Prompt link has been revoked',
    prompt_link_expired: 'Prompt link has expired',
    prompt_link_exhausted: 'Prompt link has reached its usage limit',
  };
  res.status(410).json({
    error: messages[failure.code],
    code: failure.code,
    ...(failure.status ? { status: failure.status } : {}),
  });
}

function readParamId(req: Request): string {
  const raw = req.params['id'];
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

const VALID_CLIENT_EVENT_KINDS = new Set(['opened', 'applied', 'dismissed']);

export interface RegisterPromptLinksRoutesDeps {
  store: PromptLinkStore;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
}

/**
 * Process-global prompt-link tracking routes. Authenticated behind the daemon
 * auth gate; list/revoke/delete are scoped to the creating actor when OAuth
 * sessions are active, while recipient fetch and event reporting accept any
 * authenticated caller holding the high-entropy link id.
 */
export function registerPromptLinksRoutes(
  app: Application,
  deps: RegisterPromptLinksRoutesDeps,
): void {
  const { store, mutate, safeBody } = deps;

  app.get('/prompt-links', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const currentActor = resolvePromptLinkActor(req);
      const links = await store.list(currentActor);
      res.json({ links, currentActor });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to list prompt links',
      });
    }
  });

  app.post('/prompt-links', mutate(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = safeBody(req);
      const actor = resolvePromptLinkActor(req);
      const link = await store.create(
        body as unknown as DaemonCreatePromptLinkRequest,
        actor,
      );
      res.status(201).json({ link });
    } catch (error) {
      if (error instanceof PromptLinkValidationError) {
        res.status(400).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to create prompt link',
      });
    }
  });

  app.get('/prompt-links/:id', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await store.getForRecipient(readParamId(req));
      if (!result.ok) {
        sendLookupFailure(res, result);
        return;
      }
      res.json({ link: result.link });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to fetch prompt link',
      });
    }
  });

  app.post('/prompt-links/:id/events', mutate(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = safeBody(req);
      const kind = body['kind'];
      if (typeof kind !== 'string' || !VALID_CLIENT_EVENT_KINDS.has(kind)) {
        res.status(400).json({
          error: '`kind` must be one of `opened`, `applied`, or `dismissed`',
          code: 'invalid_prompt_link_event_kind',
        });
        return;
      }
      const actor = resolvePromptLinkActor(req);
      const result = await store.recordClientEvent(
        readParamId(req),
        body as unknown as DaemonPromptLinkEventRequest,
        actor,
      );
      if (!result.ok) {
        if (result.code === 'prompt_link_scope_mismatch') {
          res.status(409).json({
            error: 'Prompt link scope does not match target workspace/session',
            code: result.code,
          });
          return;
        }
        sendLookupFailure(res, { code: result.code, status: result.status });
        return;
      }
      res.json({ recorded: true });
    } catch (error) {
      if (error instanceof PromptLinkValidationError) {
        res.status(400).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to record prompt link event',
      });
    }
  });

  app.post('/prompt-links/:id/revoke', mutate(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const actor = resolvePromptLinkActor(req);
      const result = await store.revoke(readParamId(req), actor);
      if (!result.ok) {
        res.status(result.code === 'prompt_link_forbidden' ? 403 : 404).json({
          error:
            result.code === 'prompt_link_forbidden'
              ? 'Only the creator can revoke this prompt link'
              : 'Prompt link not found',
          code: result.code,
        });
        return;
      }
      res.json({ link: result.link });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to revoke prompt link',
      });
    }
  });

  app.delete('/prompt-links/:id', mutate(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const actor = resolvePromptLinkActor(req);
      const result = await store.remove(readParamId(req), actor);
      if (!result.ok) {
        res.status(result.code === 'prompt_link_forbidden' ? 403 : 404).json({
          error:
            result.code === 'prompt_link_forbidden'
              ? 'Only the creator can delete this prompt link'
              : 'Prompt link not found',
          code: result.code,
        });
        return;
      }
      res.json({ deleted: true });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to delete prompt link',
      });
    }
  });
}
