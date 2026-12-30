/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import express, {
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

const statuses = new Map([
  ['invalid_input', 400],
  ['invalid_password', 400],
  ['invalid_credentials', 401],
  ['forbidden', 403],
  ['not_found', 404],
  ['conflict', 409],
  ['rate_limited', 429],
  ['state_full', 507],
]);

function bearer(req: Request): string {
  return /^Bearer +([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

function field(req: Request, key: string): string {
  const value: unknown = req.body?.[key];
  if (typeof value !== 'string' || !value) throw new Error('invalid_input');
  return value;
}

function publicUser({ actorId, username, role, enabled }: TeamUser) {
  return { actorId, username, role, enabled };
}

export function createTeamAuth(users: TeamUsers, bootstrapToken: string) {
  const router: express.Router = express.Router();
  const sessions = new Map<string, { actorId: string; expires: number }>();
  const failures = new Map<string, { count: number; expires: number }>();
  const bootstrap = Buffer.from(bootstrapToken);

  function resolve(token: string): TeamUser | undefined {
    const session = sessions.get(token);
    if (!session) return undefined;
    const user = users.get(session.actorId);
    if (session.expires > Date.now() && user?.enabled) return user;
    sessions.delete(token);
    return undefined;
  }

  function revoke(actorId: string) {
    for (const [token, session] of sessions) {
      if (session.actorId === actorId) sessions.delete(token);
    }
  }

  function issue(res: Response, user: TeamUser | undefined) {
    if (!user?.enabled) throw new Error('invalid_credentials');
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expires <= now) sessions.delete(token);
    }
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, {
      actorId: user.actorId,
      expires: now + 12 * 60 * 60_000,
    });
    res.json({ user: publicUser(user), token });
  }

  const json = express.json({ limit: '8kb', inflate: false });
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    const site = req.get('Sec-Fetch-Site');
    const host = req.headers.host;
    let ownOrigin: string | undefined;
    try {
      ownOrigin = host
        ? new URL(`${req.protocol}://${host}`).origin
        : undefined;
    } catch {
      ownOrigin = undefined;
    }
    if (
      !ownOrigin ||
      (origin !== undefined && origin !== ownOrigin) ||
      (site && site !== 'same-origin' && site !== 'none')
    ) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const length = Number(req.headers['content-length'] ?? 0);
    if (
      length > 8192 ||
      ((length || req.headers['transfer-encoding']) &&
        !req.is('application/json'))
    ) {
      res.status(400).json({ error: 'invalid_input' });
      return;
    }
    json(req, res, (error) => {
      if (error) res.status(400).json({ error: 'invalid_input' });
      else next();
    });
  });

  // Keep credential checks and session issuance in the same order as revocations.
  let tail = Promise.resolve();
  let pending = 0;
  function serial(
    handler: (req: Request, res: Response) => Promise<void>,
  ): RequestHandler {
    return async (req, res) => {
      if (pending >= 32) throw new Error('rate_limited');
      pending++;
      const task = tail.then(() => handler(req, res));
      tail = task.catch(() => {});
      try {
        await task;
      } finally {
        pending--;
      }
    };
  }

  router.get('/auth/status', (_req, res) => {
    res.json({ needsSetup: users.needsSetup() });
  });
  router.post(
    '/auth/setup',
    serial(async (req, res) => {
      const token = Buffer.from(bearer(req));
      if (
        !token.length ||
        token.length !== bootstrap.length ||
        !timingSafeEqual(token, bootstrap)
      ) {
        throw new Error('invalid_credentials');
      }
      if (!users.needsSetup()) throw new Error('conflict');
      issue(res, await users.setup(field(req, 'password')));
    }),
  );
  router.post(
    '/auth/login',
    serial(async (req, res) => {
      if (users.needsSetup()) throw new Error('invalid_credentials');
      const username = field(req, 'username');
      const password = field(req, 'password');
      const now = Date.now();
      for (const [key, bucket] of failures) {
        if (bucket.expires <= now) failures.delete(key);
      }
      const ip = req.ip ?? req.socket.remoteAddress ?? '';
      const bucket = failures.get(ip) ?? { count: 0, expires: now + 60_000 };
      if (bucket.count >= 10) throw new Error('rate_limited');
      bucket.count++;
      failures.set(ip, bucket);
      issue(res, await users.authenticate(username, password));
      bucket.count--;
    }),
  );

  function authenticated(
    handler: (
      req: Request,
      res: Response,
      user: TeamUser,
    ) => void | Promise<void>,
    admin = false,
  ) {
    return serial(async (req, res) => {
      const user = resolve(bearer(req));
      if (!user) throw new Error('invalid_credentials');
      if (admin && user.role !== 'ADMIN') throw new Error('forbidden');
      await handler(req, res, user);
    });
  }

  router.get(
    '/auth/me',
    authenticated((_req, res, user) => {
      res.json({ user: publicUser(user) });
    }),
  );
  router.post(
    '/auth/logout',
    authenticated((req, res) => {
      sessions.delete(bearer(req));
      res.sendStatus(204);
    }),
  );
  router.put(
    '/auth/password',
    authenticated(async (req, res, user) => {
      await users.changePassword(
        user.actorId,
        field(req, 'currentPassword'),
        field(req, 'password'),
      );
      revoke(user.actorId);
      res.sendStatus(204);
    }),
  );
  router.get(
    '/users',
    authenticated((_req, res) => {
      res.json({ users: users.list().map(publicUser) });
    }, true),
  );
  router.post(
    '/users',
    authenticated(async (req, res) => {
      const user = await users.create(
        field(req, 'username'),
        field(req, 'password'),
      );
      res.json({ user: publicUser(user) });
    }, true),
  );
  router.patch(
    '/users/:actorId',
    authenticated(async (req, res) => {
      const enabled: unknown = req.body?.enabled;
      if (typeof enabled !== 'boolean') throw new Error('invalid_input');
      const actorId = req.params['actorId'] as string;
      await users.setEnabled(actorId, enabled);
      if (!enabled) revoke(actorId);
      res.sendStatus(204);
    }, true),
  );
  router.post(
    '/users/:actorId/reset-password',
    authenticated(async (req, res) => {
      const actorId = req.params['actorId'] as string;
      await users.resetPassword(actorId, field(req, 'password'));
      revoke(actorId);
      res.sendStatus(204);
    }, true),
  );
  router.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  const handleError: express.ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    _next,
  ) => {
    const code = error instanceof Error ? error.message : '';
    const status = statuses.get(code);
    res.status(status ?? 500).json({ error: status ? code : 'internal_error' });
  };
  router.use(handleError);
  return { router, resolve };
}

export type TeamAuth = ReturnType<typeof createTeamAuth>;
