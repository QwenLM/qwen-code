/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from '@qwen-code/acp-bridge';
import type { Application, Request, RequestHandler, Response } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  parseAndValidateWorkspaceClientId,
  validateMcpRuntimeServerName,
} from '../server/request-helpers.js';
import type {
  SubSessionPrepareAckAction,
  SubSessionPrepareCoordinator,
} from '../sub-session-prepare.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import { requireSessionRuntime } from './session-runtime.js';

export interface RegisterSessionMcpPrepareRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  subSessionPrepare: SubSessionPrepareCoordinator;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

function resolveSessionValidationBridges(
  workspaceRegistry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  sessionId: string,
): AcpSessionBridge[] {
  const bridges: AcpSessionBridge[] = [runtime.bridge];
  let parentSessionId: string | undefined;
  try {
    parentSessionId =
      runtime.bridge.getSessionSummary(sessionId).parentSessionId;
  } catch {
    return bridges;
  }
  if (!parentSessionId) return bridges;
  const parentOwner =
    workspaceRegistry.resolveLiveSessionOwner(parentSessionId);
  if (
    parentOwner.kind === 'found' &&
    (parentOwner.runtime.primary || parentOwner.runtime.trusted) &&
    parentOwner.runtime.bridge !== runtime.bridge
  ) {
    bridges.push(parentOwner.runtime.bridge);
  }
  return bridges;
}

function isAuthorizedSessionMcpClient(
  workspaceRegistry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  sessionId: string,
  clientId: string,
): boolean {
  if (runtime.bridge.isKnownClientId?.(sessionId, clientId)) {
    return true;
  }
  const parentSessionId =
    runtime.bridge.getSessionSummary(sessionId).parentSessionId;
  if (!parentSessionId) return false;
  if (runtime.bridge.getSessionOwnerClientId?.(parentSessionId) === clientId) {
    return true;
  }
  const parentOwner =
    workspaceRegistry.resolveLiveSessionOwner(parentSessionId);
  if (
    parentOwner.kind === 'found' &&
    (parentOwner.runtime.primary || parentOwner.runtime.trusted)
  ) {
    return (
      parentOwner.runtime.bridge.getSessionOwnerClientId?.(parentSessionId) ===
      clientId
    );
  }
  return false;
}

function requireTrustedSessionRuntime(
  workspaceRegistry: WorkspaceRegistry,
  req: Request,
  res: Response,
  route: string,
  qualified: boolean,
  daemonLog?: DaemonLogger,
): WorkspaceRuntime | undefined {
  if (qualified) {
    const runtime = resolveWorkspaceRuntimeFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return undefined;
    return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : undefined;
  }
  const sessionId = req.params['id'] ?? '';
  const runtime = requireSessionRuntime({
    sessionId,
    route,
    res,
    workspaceRegistry,
    daemonLog,
  });
  if (!runtime) return undefined;
  return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : undefined;
}

function parseRequiredClientId(
  req: Request,
  res: Response,
  bridges: readonly AcpSessionBridge[],
  errorMessage: string,
): string | undefined {
  const clientId = parseAndValidateWorkspaceClientId(req, res, bridges);
  if (clientId === null) return undefined;
  if (!clientId) {
    res.status(400).json({
      error: errorMessage,
      code: 'missing_client_id',
    });
    return undefined;
  }
  return clientId;
}

export function registerSessionMcpPrepareRoutes(
  app: Application,
  deps: RegisterSessionMcpPrepareRoutesDeps,
): void {
  const {
    workspaceRegistry,
    subSessionPrepare,
    mutate,
    safeBody,
    sendBridgeError,
    daemonLog,
  } = deps;

  const registerFor = (prefix: string, qualified: boolean): void => {
    const mcpBase = `${prefix}/session/:id/mcp/servers`;
    const prepareBase = `${prefix}/session/:id/sub-session-prepare`;

    app.post(mcpBase, mutate({ strict: true }), async (req, res) => {
      const route = `POST ${mcpBase}`;
      const runtime = requireTrustedSessionRuntime(
        workspaceRegistry,
        req,
        res,
        route,
        qualified,
        daemonLog,
      );
      if (!runtime) return;
      const sessionId = req.params['id'] ?? '';
      const body = safeBody(req);
      const name = body['name'];
      if (!validateMcpRuntimeServerName(name, res)) return;
      const config = body['config'];
      if (
        typeof config !== 'object' ||
        config === null ||
        Array.isArray(config)
      ) {
        res.status(400).json({
          error: '`config` must be a non-null object',
          code: 'missing_required_field',
          field: 'config',
        });
        return;
      }
      const clientId = parseRequiredClientId(
        req,
        res,
        resolveSessionValidationBridges(workspaceRegistry, runtime, sessionId),
        '`X-Qwen-Client-Id` header is required for session runtime MCP mutation',
      );
      if (!clientId) return;
      try {
        runtime.generationGuard?.assertOpen();
        if (
          !isAuthorizedSessionMcpClient(
            workspaceRegistry,
            runtime,
            sessionId,
            clientId,
          )
        ) {
          res.status(403).json({
            error:
              'Client is not authorized to mutate runtime MCP servers for this session.',
            code: 'forbidden_session_client',
          });
          return;
        }
        const result = await runtime.bridge.addSessionRuntimeMcpServer(
          sessionId,
          name,
          config as Record<string, unknown>,
          clientId,
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route, sessionId });
      }
    });

    app.delete(
      `${mcpBase}/:name`,
      mutate({ strict: true }),
      async (req, res) => {
        const route = `DELETE ${mcpBase}/:name`;
        const runtime = requireTrustedSessionRuntime(
          workspaceRegistry,
          req,
          res,
          route,
          qualified,
          daemonLog,
        );
        if (!runtime) return;
        const sessionId = req.params['id'] ?? '';
        const name = req.params['name'] ?? '';
        if (!validateMcpRuntimeServerName(name, res)) return;
        const clientId = parseRequiredClientId(
          req,
          res,
          resolveSessionValidationBridges(
            workspaceRegistry,
            runtime,
            sessionId,
          ),
          '`X-Qwen-Client-Id` header is required for session runtime MCP mutation',
        );
        if (!clientId) return;
        try {
          runtime.generationGuard?.assertOpen();
          if (
            !isAuthorizedSessionMcpClient(
              workspaceRegistry,
              runtime,
              sessionId,
              clientId,
            )
          ) {
            res.status(403).json({
              error:
                'Client is not authorized to mutate runtime MCP servers for this session.',
              code: 'forbidden_session_client',
            });
            return;
          }
          const result = await runtime.bridge.removeSessionRuntimeMcpServer(
            sessionId,
            name,
            clientId,
          );
          runtime.generationGuard?.assertOpen();
          res.status(200).json(result);
        } catch (err) {
          sendBridgeError(res, err, { route, sessionId });
        }
      },
    );

    app.post(prepareBase, mutate({ strict: true }), (req, res) => {
      const route = `POST ${prepareBase}`;
      const runtime = requireTrustedSessionRuntime(
        workspaceRegistry,
        req,
        res,
        route,
        qualified,
        daemonLog,
      );
      if (!runtime) return;
      const sessionId = req.params['id'] ?? '';
      const clientId = parseRequiredClientId(
        req,
        res,
        [runtime.bridge],
        '`X-Qwen-Client-Id` header is required to register sub-session preparation',
      );
      if (!clientId) return;
      try {
        runtime.generationGuard?.assertOpen();
        // Verify session exists; throws SessionNotFoundError when missing.
        runtime.bridge.getSessionSummary(sessionId);
        const ownerClientId =
          runtime.bridge.getSessionOwnerClientId?.(sessionId);
        if (ownerClientId !== clientId) {
          res.status(403).json({
            error:
              'Only the authoritative session owner may register sub-session preparation.',
            code: 'not_session_owner',
          });
          return;
        }
        const result = subSessionPrepare.register(
          runtime.workspaceCwd,
          sessionId,
        );
        res.status(200).json({ ok: true, ...result });
      } catch (err) {
        sendBridgeError(res, err, { route, sessionId });
      }
    });

    app.delete(prepareBase, mutate({ strict: true }), (req, res) => {
      const route = `DELETE ${prepareBase}`;
      const runtime = requireTrustedSessionRuntime(
        workspaceRegistry,
        req,
        res,
        route,
        qualified,
        daemonLog,
      );
      if (!runtime) return;
      const sessionId = req.params['id'] ?? '';
      const clientId = parseRequiredClientId(
        req,
        res,
        [runtime.bridge],
        '`X-Qwen-Client-Id` header is required to unregister sub-session preparation',
      );
      if (!clientId) return;
      try {
        runtime.generationGuard?.assertOpen();
        runtime.bridge.getSessionSummary(sessionId);
        const ownerClientId =
          runtime.bridge.getSessionOwnerClientId?.(sessionId);
        if (ownerClientId !== clientId) {
          res.status(403).json({
            error:
              'Only the authoritative session owner may unregister sub-session preparation.',
            code: 'not_session_owner',
          });
          return;
        }
        const result = subSessionPrepare.unregister(
          runtime.workspaceCwd,
          sessionId,
          clientId,
        );
        res.status(200).json({ ok: true, ...result });
      } catch (err) {
        sendBridgeError(res, err, { route, sessionId });
      }
    });

    app.post(
      `${prepareBase}/:requestId`,
      mutate({ strict: true }),
      (req, res) => {
        const route = `POST ${prepareBase}/:requestId`;
        const runtime = requireTrustedSessionRuntime(
          workspaceRegistry,
          req,
          res,
          route,
          qualified,
          daemonLog,
        );
        if (!runtime) return;
        const sessionId = req.params['id'] ?? '';
        const requestId = req.params['requestId'] ?? '';
        if (!requestId) {
          res.status(400).json({
            error: 'Preparation request id is required',
            code: 'invalid_request_id',
          });
          return;
        }
        const body = safeBody(req);
        const action = body['action'];
        if (action !== 'ready' && action !== 'abort') {
          res.status(400).json({
            error: '`action` must be "ready" or "abort"',
            code: 'invalid_prepare_action',
          });
          return;
        }
        const reason = body['reason'];
        if (reason !== undefined && typeof reason !== 'string') {
          res.status(400).json({
            error: '`reason` must be a string when provided',
            code: 'invalid_prepare_reason',
          });
          return;
        }
        const clientId = parseRequiredClientId(
          req,
          res,
          [runtime.bridge],
          '`X-Qwen-Client-Id` header is required to acknowledge sub-session preparation',
        );
        if (!clientId) return;
        try {
          runtime.generationGuard?.assertOpen();
          const result = subSessionPrepare.acknowledge({
            workspaceCwd: runtime.workspaceCwd,
            parentSessionId: sessionId,
            requestId,
            clientId,
            action: action as SubSessionPrepareAckAction,
            ...(reason !== undefined ? { reason } : {}),
          });
          if (!result.ok) {
            res.status(result.status).json({
              error: result.error,
              code: result.code,
            });
            return;
          }
          res.status(200).json(result);
        } catch (err) {
          sendBridgeError(res, err, { route, sessionId });
        }
      },
    );
  };

  registerFor('', false);
  registerFor('/workspaces/:workspace', true);
}
