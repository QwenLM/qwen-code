/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { AccessAuditRecord } from './server/access-audit.js';

const operations = new Map([
  ['POST /auth/setup', 'auth.setup'],
  ['POST /auth/login', 'auth.login'],
  ['POST /auth/logout', 'auth.logout'],
  ['PUT /auth/password', 'auth.password'],
  ['GET /auth/me', 'auth.me'],
  ['GET /users', 'users.list'],
  ['POST /users', 'users.create'],
  ['PATCH /users/:actorId', 'users.setEnabled'],
  ['POST /users/:actorId/reset-password', 'users.resetPassword'],
  ['POST /workspaces/members/query', 'members.query'],
  ['POST /workspaces/members/set', 'members.set'],
  ['POST /workspaces/sessions/create', 'sessions.create'],
  ['POST /workspaces/sessions/share', 'sessions.setSharing'],
  ['POST /workspaces/sessions/chat', 'sessions.chat'],
  ['POST /workspaces/sessions/cancel', 'sessions.cancel'],
  ['GET /models', 'models.list'],
  ['PUT /models', 'models.assign'],
  ['GET /usage', 'usage.read'],
  ['PUT /usage/budget', 'usage.budget'],
]);

type TeamAuditRecord = Pick<
  AccessAuditRecord,
  'timestamp' | 'status' | 'outcome'
> & {
  operation: string;
  actorId?: string;
  targetActorId?: string;
  workspaceId?: string;
};

export function createTeamAudit() {
  const records: TeamAuditRecord[] = [];
  const observe: RequestHandler = (req, res, next) => {
    function finish() {
      res.off('finish', finish);
      res.off('close', finish);
      let operation = operations.get(`${req.method} ${req.route?.path}`);
      if (!operation) return;
      if (operation === 'users.setEnabled') {
        if (req.body?.enabled === true) operation = 'users.enable';
        if (req.body?.enabled === false) operation = 'users.disable';
      }
      if (operation === 'members.set') {
        const role = res.locals['teamGrantRole'];
        if (role === 'READER') operation = 'members.grantReader';
        if (role === 'OPERATOR') operation = 'members.grantOperator';
        if (role === 'NONE') operation = 'members.revoke';
      }
      if (operation === 'sessions.setSharing') {
        const shared = res.locals['teamShared'];
        if (shared === true) operation = 'sessions.share';
        if (shared === false) operation = 'sessions.unshare';
      }
      const status = res.headersSent ? res.statusCode : undefined;
      if (operation === 'auth.me' && status && status >= 200 && status < 300)
        return;
      const { teamActorId, teamTargetActorId, teamWorkspaceId } = res.locals;
      records.unshift({
        timestamp: new Date().toISOString(),
        operation,
        status,
        outcome:
          !status || status >= 500
            ? 'error'
            : status >= 300
              ? 'rejected'
              : 'allowed',
        actorId: teamActorId,
        targetActorId: teamTargetActorId,
        workspaceId: teamWorkspaceId,
      });
      if (records.length > 200) records.pop();
    }
    res.once('finish', finish);
    res.once('close', finish);
    next();
  };
  return { observe, recent: () => records.slice() };
}
