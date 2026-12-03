/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  SubSessionTargetWorkspace,
  SubSessionWorkspaceResolution,
} from '../create-sub-session.js';
import type {
  DaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
} from '../daemon-link-grants.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export const DAEMON_LINK_PROTOCOL_VERSION = 1;

export interface DaemonLinkWorkspaces {
  resolve(selector: string): SubSessionWorkspaceResolution;
  listTargets(): SubSessionTargetWorkspace[];
}

export interface DaemonLinkRouteDeps {
  authenticator: ReturnType<typeof createDaemonLinkGrantAuthenticator>;
  workspaces: DaemonLinkWorkspaces;
  workspaceRegistry: Pick<WorkspaceRegistry, 'getByWorkspaceId'>;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  isDaemonDraining?: () => boolean;
}

const REFUSAL_STATUS = {
  not_ready: 503,
  draining: 503,
  workspace_not_found: 404,
  workspace_untrusted: 403,
} as const;

/**
 * Routes another daemon calls to start sub-sessions here. They sit before the
 * bearer gate and accept only a link grant: the daemon's own token is not
 * one. Every route is selected-runtime scoped and never falls back to the
 * primary runtime.
 */
export function registerDaemonLinkRoutes(
  app: Application,
  deps: DaemonLinkRouteDeps,
): void {
  const json = express.json({ limit: '16kb' });
  const sourceOf = (req: Request) =>
    req.ip || req.socket.remoteAddress || 'unknown';
  const refuse = (
    res: Response,
    status: number,
    code: string,
    error: string,
    extra: Record<string, unknown> = {},
  ) => {
    res.status(status).json({ error, code, ...extra });
  };
  const limited = (req: Request, res: Response, key: string) => {
    if (!deps.rateLimiter || deps.rateLimiter.checkRate(key, 'mutation')) {
      return false;
    }
    refuse(res, 429, 'rate_limit_exceeded', 'Rate limit exceeded');
    return true;
  };

  // Runs before the body is parsed, so a wrong secret gets nothing read on
  // its behalf. Failures are throttled per source, so guessing stays bounded.
  const authenticated: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const header = req.headers.authorization;
    const secret =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : '';
    void Promise.resolve(
      secret ? deps.authenticator.authenticate(secret) : undefined,
    ).then((grant) => {
      if (!grant) {
        if (limited(req, res, `daemon-link:auth-failure:${sourceOf(req)}`)) {
          return;
        }
        refuse(
          res,
          401,
          'unauthorized',
          'A valid daemon link grant is required.',
        );
        return;
      }
      if (limited(req, res, `daemon-link:${grant.id}`)) return;
      res.locals['daemonLinkGrant'] = grant;
      json(req, res, (error?: unknown) => {
        if (error) {
          refuse(res, 400, 'invalid_request', 'Invalid JSON request body.');
          return;
        }
        next();
      });
    }, next);
  };

  /** Whether the grant reaches a workspace; a grant without a list reaches all. */
  const reaches = (grant: DaemonLinkGrant, workspaceId: string) =>
    grant.workspaces === undefined ||
    grant.workspaces.some((entry) => {
      const listed = deps.workspaces.resolve(entry);
      return listed.kind === 'found' && listed.workspaceId === workspaceId;
    });

  app.post(
    '/daemon-link/sub-sessions/resolve',
    authenticated,
    (req: Request, res: Response) => {
      const grant = res.locals['daemonLinkGrant'] as DaemonLinkGrant;
      const body: unknown = req.body;
      const input =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      if (
        input !== undefined &&
        typeof input['protocolVersion'] === 'number' &&
        input['protocolVersion'] !== DAEMON_LINK_PROTOCOL_VERSION
      ) {
        refuse(
          res,
          400,
          'unsupported_protocol_version',
          `This daemon speaks daemon link protocol version ${DAEMON_LINK_PROTOCOL_VERSION}.`,
          { supportedProtocolVersions: [DAEMON_LINK_PROTOCOL_VERSION] },
        );
        return;
      }
      const selector = input?.['workspace'];
      if (
        input === undefined ||
        input['protocolVersion'] !== DAEMON_LINK_PROTOCOL_VERSION ||
        typeof selector !== 'string' ||
        selector.trim().length === 0 ||
        Object.keys(input).some(
          (key) => key !== 'protocolVersion' && key !== 'workspace',
        )
      ) {
        refuse(
          res,
          400,
          'invalid_resolve_request',
          'Send {"protocolVersion": 1, "workspace": "<path or id>"}.',
        );
        return;
      }

      const usable = deps.workspaces
        .listTargets()
        .filter((target) => reaches(grant, target.workspaceId));
      if (deps.isDaemonDraining?.()) {
        refuse(res, 503, 'draining', 'This daemon is shutting down.');
        return;
      }
      const resolution = deps.workspaces.resolve(selector);
      // A grant limited to some workspaces learns nothing about the others,
      // not even whether they exist.
      const inScope =
        grant.workspaces === undefined ||
        (resolution.kind === 'found'
          ? reaches(grant, resolution.workspaceId)
          : grant.workspaces.includes(selector));
      if (!inScope) {
        refuse(
          res,
          403,
          'workspace_not_allowed',
          `This grant does not reach "${selector}".`,
          { workspaces: usable },
        );
        return;
      }
      if (resolution.kind === 'refused') {
        const messages = {
          not_ready: 'The workspace is not ready yet. Try again shortly.',
          draining: 'The workspace is shutting down.',
          workspace_not_found: `No registered workspace matches "${selector}".`,
          workspace_untrusted: `The workspace "${selector}" is not trusted.`,
        };
        refuse(
          res,
          REFUSAL_STATUS[resolution.code],
          resolution.code,
          messages[resolution.code],
          { workspaces: usable },
        );
        return;
      }
      // A consensus bridge fixes its voters when an approval is issued, so a
      // person opening the child later could not vote on it.
      if (
        deps.workspaceRegistry.getByWorkspaceId(resolution.workspaceId)?.bridge
          .permissionPolicy === 'consensus'
      ) {
        refuse(
          res,
          409,
          'consensus_unsupported',
          'The workspace uses consensus approvals, which sub-sessions from another daemon do not support.',
        );
        return;
      }
      res.json({
        protocolVersion: DAEMON_LINK_PROTOCOL_VERSION,
        workspaceId: resolution.workspaceId,
        workspaceCwd: resolution.workspaceCwd,
        workspaceGeneration: resolution.workspaceGeneration,
      });
    },
  );
}
