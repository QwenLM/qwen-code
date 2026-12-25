/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';
import type { ManagedLocalPersonalWorker } from './managed-local-personal-worker.js';
import { isLoopbackWorkerGatewayHost } from './managed-local-worker-management.js';

function contains(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return (
    rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

async function pairing(body: unknown, directory: string) {
  if (!body || typeof body !== 'object') return;
  const {
    serverUrl,
    token,
    allowedRoots,
    allowShell = false,
  } = body as Record<string, unknown>;
  if (
    typeof serverUrl !== 'string' ||
    !URL.canParse(serverUrl) ||
    typeof token !== 'string' ||
    !token.trim() ||
    typeof allowShell !== 'boolean' ||
    !Array.isArray(allowedRoots) ||
    !allowedRoots.length ||
    allowedRoots.length > 32 ||
    !allowedRoots.every(
      (root): root is string =>
        typeof root === 'string' && path.isAbsolute(root),
    )
  )
    return;
  const url = new URL(serverUrl);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && isLoopbackWorkerGatewayHost(url.hostname))
    )
  )
    return;
  const data = await realpath(directory);
  const home = await realpath(homedir());
  const privatePath = path.join(home, '.qwen');
  const privateDir = await realpath(privatePath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return privatePath;
      throw error;
    },
  );
  const roots = await Promise.all(allowedRoots.map((root) => realpath(root)));
  for (const root of roots) {
    if (
      root !== root.trim() ||
      contains(root, home) ||
      contains(root, data) ||
      contains(data, root) ||
      contains(root, privateDir) ||
      contains(privateDir, root) ||
      !(await stat(root)).isDirectory()
    )
      return;
  }
  return {
    serverUrl: url.origin,
    token: token.trim(),
    allowedRoots: roots,
    allowShell,
  };
}

export function mountManagedLocalWorkerRoutes(
  app: express.Application,
  directory: string,
  {
    controller,
    authorized,
  }: {
    controller: Pick<
      ManagedLocalPersonalWorker,
      'status' | 'pair' | 'start' | 'stop' | 'disconnect'
    >;
    authorized: (req: express.Request) => boolean;
  },
) {
  const base = '/managed/local/worker';
  app.use(base, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
    if (!isLoopbackAddress(peer) || !isLoopbackBind(req.hostname)) {
      res.sendStatus(404);
      return;
    }
    if (!authorized(req)) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  app.get(base, async (_req, res) => {
    res.json(await controller.status());
  });
  app.post(
    `${base}/pair`,
    express.json({ limit: '16kb' }),
    async (req, res) => {
      const input = await pairing(req.body, directory).catch(() => undefined);
      if (!input) {
        res.status(400).json({ error: 'invalid_worker_pairing' });
        return;
      }
      res.json(await controller.pair(input));
    },
  );
  for (const action of ['start', 'stop', 'disconnect'] as const) {
    app.post(`${base}/${action}`, async (_req, res) => {
      res.json(await controller[action]());
    });
  }
  const failure: express.ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(400).json({ error: 'worker_operation_failed' });
  };
  app.use(base, failure);
}
