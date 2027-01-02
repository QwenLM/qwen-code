/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import express, { type Request, type Response } from 'express';
import { createTeamAudit } from './managed-team-audit.js';
import { createTeamChat } from './managed-team-chat.js';
import { z } from 'zod';
import { createTeamTextModel } from './managed-team-text-model.js';
import {
  openTeamCatalog,
  type parseTeamModels,
} from './managed-team-catalog.js';
import { openTeamUsage } from './managed-team-usage.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import {
  reachesPasswordComparison,
  type TeamUser,
  type TeamUsers,
} from './managed-team-users.js';
import {
  mountTeamWorkspaces,
  type TeamWorkspaceConfig,
} from './managed-team-workspaces.js';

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

const MAX_CONCURRENT_LOGINS_PER_ADDRESS = 4;
const jsonLimit = 8 * 1024;
const largeJsonLimit = 32 * 1024;
const modelIdList = z
  .array(z.string())
  .refine((ids) => Buffer.byteLength(JSON.stringify(ids)) <= jsonLimit);

export function createTeamAuth(
  users: TeamUsers,
  bootstrapToken: string,
  workspace?: TeamWorkspaceConfig,
  settings?: { directory: string; models: ReturnType<typeof parseTeamModels> },
) {
  const router: express.Router = express.Router();
  const catalog =
    settings && openTeamCatalog(settings.directory, settings.models);
  const usage = settings && openTeamUsage(settings.directory);
  const available = (actorId: string) => {
    const ids = catalog?.allowed(actorId) ?? [];
    return (settings?.models ?? [])
      .filter((m) => ids.includes(m.id))
      .map(({ id, model }) => ({ id, model }));
  };
  const chat =
    workspace && settings?.models.length && usage && catalog
      ? createTeamChat(
          (actorId, workspaceId, requested) => {
            const allowed = catalog.allowed(actorId);
            const id = requested ?? allowed[0];
            const entry = settings.models.find((m) => m.id === id);
            if (!entry || !allowed.includes(id)) return undefined;
            const model = createTeamTextModel(String(entry.port), entry.model)!;
            return {
              id,
              run: (messages, signal) =>
                model(messages, signal, (tokens) => {
                  try {
                    usage.record(actorId, workspaceId, id, tokens);
                  } catch {
                    writeStderrLineSafe(
                      '[team-usage] Could not record usage in team-usage.json',
                    );
                  }
                }),
            };
          },
          resolve,
          workspace,
          available,
        )
      : undefined;
  const sessions = new Map<
    string,
    {
      actorId: string;
      expires: number;
      sockets: Set<Duplex>;
      timer?: NodeJS.Timeout;
    }
  >();
  const failures = new Map<string, { count: number; expires: number }>();
  const activeLogins = new Map<string, number>();
  const bootstrap = Buffer.from(bootstrapToken);

  function failureKey(req: Request, scope: string, account?: string) {
    const normalized = account?.trim().toLowerCase();
    return normalized
      ? `${scope}:${normalized}`
      : `${scope}-ip:${req.ip ?? req.socket.remoteAddress ?? ''}`;
  }

  function assertAllowed(key: string, now: number) {
    for (const [entry, bucket] of failures) {
      if (bucket.expires <= now) failures.delete(entry);
    }
    if ((failures.get(key)?.count ?? 0) >= 10) {
      throw new Error('rate_limited');
    }
  }

  function recordFailure(key: string, now: number) {
    const bucket = failures.get(key) ?? { count: 0, expires: now + 60_000 };
    bucket.count++;
    failures.set(key, bucket);
  }

  function clearFailure(key: string) {
    const bucket = failures.get(key);
    if (!bucket) return;
    if (bucket.count <= 1) failures.delete(key);
    else bucket.count--;
  }

  function resolve(token: string): TeamUser | undefined {
    const session = sessions.get(token);
    if (!session) return undefined;
    const user = users.get(session.actorId);
    if (session.expires > Date.now() && user?.enabled) return user;
    invalidate(token);
    return undefined;
  }

  function invalidate(token: string) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    chat?.logout(token);
    clearTimeout(session.timer);
    for (const socket of session.sockets) socket.destroy();
  }

  function trackSocket(token: string, socket: Duplex): boolean {
    const session = sessions.get(token);
    if (!session || !resolve(token)) return false;
    session.timer ??= setTimeout(
      () => invalidate(token),
      session.expires - Date.now(),
    ).unref();
    session.sockets.add(socket);
    socket.once('close', () => {
      session.sockets.delete(socket);
      if (!session.sockets.size) {
        clearTimeout(session.timer);
        delete session.timer;
      }
    });
    return true;
  }

  function revoke(actorId: string) {
    for (const [token, session] of sessions) {
      if (session.actorId === actorId) invalidate(token);
    }
  }

  function issue(res: Response, user: TeamUser | undefined) {
    if (!user?.enabled) throw new Error('invalid_credentials');
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expires <= now) invalidate(token);
    }
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, {
      actorId: user.actorId,
      expires: now + 12 * 60 * 60_000,
      sockets: new Set(),
    });
    res.locals['teamActorId'] = user.actorId;
    res.json({ user: publicUser(user), token });
  }

  const audit = createTeamAudit();
  router.use(audit.observe);
  const json = express.json({ limit: jsonLimit, inflate: false });
  const largeJson = express.json({ limit: largeJsonLimit, inflate: false });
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
    const largeBody =
      (chat && /^\/workspaces\/sessions\/chat\/?$/iu.test(req.path)) ||
      (catalog && req.method === 'PUT' && /^\/models\/?$/iu.test(req.path));
    if (
      length > (largeBody ? largeJsonLimit : jsonLimit) ||
      ((length || req.headers['transfer-encoding']) &&
        !req.is('application/json'))
    ) {
      res.status(400).json({ error: 'invalid_input' });
      return;
    }
    (largeBody ? largeJson : json)(req, res, (error) => {
      if (error) res.status(400).json({ error: 'invalid_input' });
      else next();
    });
  });

  // Keep credential checks and session issuance in the same order as revocations.
  let tail = Promise.resolve();
  let pending = 0;
  function serial(
    handler: (req: Request, res: Response) => Promise<void>,
  ): (req: Request, res: Response) => Promise<void> {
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
      const now = Date.now();
      const key = failureKey(req, 'setup');
      assertAllowed(key, now);
      const token = Buffer.from(bearer(req));
      if (
        !token.length ||
        token.length !== bootstrap.length ||
        !timingSafeEqual(token, bootstrap)
      ) {
        recordFailure(key, now);
        throw new Error('invalid_credentials');
      }
      if (!users.needsSetup()) {
        clearFailure(key);
        throw new Error('conflict');
      }
      const user = await users.setup(field(req, 'password'));
      clearFailure(key);
      issue(res, user);
    }),
  );
  const login = serial(async (req, res) => {
    if (users.needsSetup()) throw new Error('invalid_credentials');
    const username = field(req, 'username');
    const password = field(req, 'password');
    const now = Date.now();
    const key = failureKey(req, 'login', username);
    assertAllowed(key, now);
    if (reachesPasswordComparison(username, password)) {
      recordFailure(key, now);
    }
    const user = await users.authenticate(username, password);
    if (user) clearFailure(key);
    issue(res, user);
  });
  router.post('/auth/login', (req, res, next) => {
    // Reject an address flood before it can occupy the shared serial queue.
    const address = req.ip ?? req.socket.remoteAddress ?? '';
    const active = activeLogins.get(address) ?? 0;
    if (active >= MAX_CONCURRENT_LOGINS_PER_ADDRESS) {
      next(new Error('rate_limited'));
      return;
    }
    activeLogins.set(address, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (activeLogins.get(address) ?? 1) - 1;
      if (remaining > 0) activeLogins.set(address, remaining);
      else activeLogins.delete(address);
    };
    void login(req, res)
      .catch((error: unknown) => {
        release();
        next(error);
      })
      .finally(release);
  });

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
      res.locals['teamActorId'] = user.actorId;
      const target = req.params['actorId'];
      if (typeof target === 'string') {
        res.locals['teamTargetActorId'] = users.get(target)?.actorId;
      }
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
      invalidate(bearer(req));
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
      res.locals['teamTargetActorId'] = user.actorId;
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
  router.get(
    '/audit',
    authenticated((_req, res) => {
      res.json({ records: audit.recent() });
    }, true),
  );
  if (catalog && usage) {
    router.get(
      '/models',
      authenticated(async (_req, res) => {
        res.json({ models: catalog.list() });
      }, true),
    );
    router.put(
      '/models',
      authenticated(async (req, res) => {
        const input = z
          .strictObject({
            actorId: z.uuid(),
            modelIds: modelIdList,
            expectedModelIds: modelIdList,
          })
          .safeParse(req.body);
        if (!input.success || users.get(input.data.actorId)?.role !== 'MEMBER')
          throw new Error('invalid_input');
        const { actorId, modelIds, expectedModelIds } = input.data;
        res.locals['teamTargetActorId'] = actorId;
        const previous = catalog.allowed(actorId);
        if (
          previous.length !== expectedModelIds.length ||
          previous.some((id) => !expectedModelIds.includes(id))
        )
          throw new Error('conflict');
        catalog.set(actorId, modelIds);
        if (previous.some((id) => !modelIds.includes(id)))
          chat?.revokeModels(actorId, modelIds);
        res.sendStatus(204);
      }, true),
    );
    router.get(
      '/usage',
      authenticated(async (req, res, user) => {
        const month = req.query['month'];
        if (
          month !== undefined &&
          (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
        )
          throw new Error('invalid_input');
        try {
          res.json(
            usage.summary(user.role === 'ADMIN' ? null : user.actorId, month),
          );
        } catch (error) {
          writeStderrLineSafe(
            '[team-usage] Could not read usage from team-usage.json',
          );
          throw error;
        }
      }),
    );
    router.put(
      '/usage/budget',
      authenticated(async (req, res) => {
        const input = z
          .strictObject({
            actorId: z.uuid().nullable(),
            tokens: z.int().positive().nullable(),
          })
          .safeParse(req.body);
        if (!input.success) throw new Error('invalid_input');
        const { actorId, tokens } = input.data;
        if (actorId !== null) {
          if (users.get(actorId)?.role !== 'MEMBER')
            throw new Error('invalid_input');
          res.locals['teamTargetActorId'] = actorId;
        }
        usage.setBudget(actorId, tokens);
        res.sendStatus(204);
      }, true),
    );
  }
  if (workspace)
    mountTeamWorkspaces(
      router,
      users,
      resolve,
      workspace,
      chat?.revoke,
      available,
    );
  if (chat) router.use(chat.router);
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
  return {
    router,
    resolve,
    trackSocket,
    ...(chat ? { closeChat: chat.close } : {}),
  };
}

export type TeamAuth = ReturnType<typeof createTeamAuth>;
