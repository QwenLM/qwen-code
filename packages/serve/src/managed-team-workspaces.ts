/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Router } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { z } from 'zod';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

const workspaceId = z.string().trim().min(1).max(256);
const auditScope = z.object({ workspaceId: workspaceId.regex(/^[\w.-]+$/) });
const selection = z.strictObject({ workspaceId });
const assignment = selection.extend({
  actorId: z.uuidv4(),
  role: z.enum(['READER', 'OPERATOR', 'NONE']),
});
const page = z.strictObject({
  limit: z.number().int().min(1).max(50),
  cursor: z.string().max(4096).nullish(),
});
const create = selection.extend({ idempotencyKey: z.uuidv4() });
const session = selection.extend({ sessionId: z.uuid() });
const share = session.extend({ shared: z.boolean() });
const debugLogger = createDebugLogger('MANAGED_TEAM_WORKSPACES');

export type TeamWorkspaceConfig = Pick<
  ManagedLocalWebOptions,
  'javaUrl' | 'tenantId' | 'signingKey' | 'actorId' | 'agentId'
>;
export function mountTeamWorkspaces(
  router: Router,
  users: TeamUsers,
  resolve: (token: string) => TeamUser | undefined,
  config: TeamWorkspaceConfig,
  revokeChat?: (actorId: string, workspaceId: string) => void,
  available?: (actorId: string) => Array<{ id: string; model: string }>,
) {
  const prefix = '/api/agent/web-shell/v1';
  function post(path: string, actorId: string, payload: unknown) {
    const body = Buffer.from(JSON.stringify(payload));
    return fetch(new URL(path, config.javaUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signedManagedHeaders({
          method: 'POST',
          path,
          body,
          signingKey: config.signingKey,
          tenantId: config.tenantId,
          actorId,
        }),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  }
  function route(
    endpoint: string,
    path: string,
    schema: z.ZodType,
    adminOnly = false,
  ) {
    router.post(endpoint, async (req, res) => {
      try {
        const token =
          /^Bearer +([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ??
          '';
        const user = resolve(token);
        if (!user?.enabled) {
          res.status(401).json({ error: 'invalid_credentials' });
          return;
        }
        res.locals['teamActorId'] = user.actorId;
        if (
          adminOnly &&
          (user.role !== 'ADMIN' || user.actorId !== config.actorId)
        ) {
          res.status(403).json({ error: 'forbidden' });
          return;
        }
        const input = schema.safeParse(req.body);
        if (!input.success) {
          res.status(400).json({ error: 'invalid_input' });
          return;
        }
        const scope = auditScope.safeParse(input.data);
        if (scope.success)
          res.locals['teamWorkspaceId'] = scope.data.workspaceId;
        if (schema === share)
          res.locals['teamShared'] = share.parse(input.data).shared;
        if (schema === assignment) {
          const { actorId, role } = assignment.parse(input.data);
          const target = users.get(actorId);
          res.locals['teamTargetActorId'] = target?.actorId;
          res.locals['teamGrantRole'] = role;
          if (
            target?.role !== 'MEMBER' ||
            (!target.enabled && role !== 'NONE')
          ) {
            res.status(400).json({ error: 'invalid_input' });
            return;
          }
        }
        let payload = input.data;
        if (schema === create) {
          const { workspaceId, idempotencyKey } = create.parse(input.data);
          const lookup = await post(`${prefix}/workspaces/get`, user.actorId, {
            workspaceId,
          });
          if (!lookup.ok) {
            await lookup.body?.cancel();
            debugLogger.error(
              'team workspace upstream request failed',
              endpoint,
              lookup.status,
            );
            res
              .status(lookup.status === 401 ? 502 : lookup.status)
              .json({ error: 'workspace_request_failed' });
            return;
          }
          const workspace = z
            .object({
              workspaceId: z.literal(workspaceId),
              defaultCwdRelative: z.string().min(1),
            })
            .safeParse(await lookup.json());
          if (!workspace.success) {
            res.status(502).json({ error: 'workspace_request_failed' });
            return;
          }
          if (resolve(token)?.actorId !== user.actorId) {
            res.status(401).json({ error: 'invalid_credentials' });
            return;
          }
          payload = {
            agentId: config.agentId,
            idempotencyKey,
            workspace: {
              workspaceId,
              cwdRelative: workspace.data.defaultCwdRelative,
            },
          };
        }
        const response = await post(path, user.actorId, payload);
        if (!response.ok) {
          await response.body?.cancel();
          debugLogger.error(
            'team workspace upstream request failed',
            endpoint,
            response.status,
          );
          res
            .status(response.status === 401 ? 502 : response.status)
            .json({ error: 'workspace_request_failed' });
          return;
        }
        if (revokeChat && schema === assignment) {
          const { role, actorId, workspaceId } = assignment.parse(input.data);
          if (role !== 'OPERATOR') revokeChat(actorId, workspaceId);
        }
        const result = await response.json();
        if (!revokeChat || user.role !== 'MEMBER') {
          if (
            endpoint === '/workspaces/sessions/query' &&
            Array.isArray(result?.data)
          ) {
            for (const item of result.data) {
              delete item.canChat;
              delete item.models;
            }
          } else if (endpoint === '/workspaces/sessions/share') {
            delete result.canChat;
            delete result.models;
          }
        } else {
          const models = available?.(user.actorId) ?? [];
          if (
            endpoint === '/workspaces/sessions/query' &&
            Array.isArray(result?.data)
          ) {
            for (const item of result.data) {
              item.canChat = item.canChat === true && models.length > 0;
              if (item.canChat) item.models = models;
              else delete item.models;
            }
          } else if (endpoint === '/workspaces/sessions/share') {
            result.canChat = result.canChat === true && models.length > 0;
            if (result.canChat) result.models = models;
            else delete result.models;
          }
        }
        res.status(response.status).json(result);
      } catch (error) {
        debugLogger.error(
          'team workspace upstream request failed',
          endpoint,
          error instanceof Error ? error.name : 'UnknownError',
        );
        if (!res.headersSent) {
          res.status(502).json({ error: 'workspace_request_failed' });
        }
      }
    });
  }
  route('/workspaces/query', `${prefix}/workspaces/query`, page);
  route('/workspaces/sessions/create', `${prefix}/sessions/create`, create);
  const sessions = '/internal/managed-workspaces/v1/sessions';
  route(
    '/workspaces/sessions/query',
    `${sessions}/query`,
    selection.extend(page.shape),
  );
  route(
    '/workspaces/sessions/read',
    `${sessions}/read`,
    session.extend(page.shape),
  );
  route('/workspaces/sessions/share', `${sessions}/share`, share);
  route(
    '/workspaces/members/query',
    `/internal/managed-workspaces/v1/members/query`,
    selection,
    true,
  );
  route(
    '/workspaces/members/set',
    `/internal/managed-workspaces/v1/members/set`,
    assignment,
    true,
  );
}
