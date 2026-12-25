/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';

const base = '/v1/personal-workers';
const responseLimit = 1024 * 1024;

async function gatewayJson(response: Response, path: string, token?: string) {
  if (!response.body) throw new Error('Missing gateway response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > responseLimit) {
      await reader.cancel();
      throw new Error('Oversized gateway response');
    }
    chunks.push(value);
  }
  const result: unknown = JSON.parse(
    Buffer.concat(chunks).toString('utf8'),
    (key, value: unknown) => {
      if (
        token &&
        (key.includes(token) ||
          (typeof value === 'string' && value.includes(token)))
      ) {
        throw new Error('Unsafe gateway response');
      }
      if (
        /(?:token|deviceCode|secret|authorization|cookie)$/i.test(key) &&
        !(key === 'enrollmentToken' && path === '/enrollment-tokens')
      ) {
        return undefined;
      }
      return value;
    },
  );
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Invalid gateway response');
  }
  if (path === '/enrollment-tokens') {
    const { pairingId, displayName, enrollmentToken, expiresAt } =
      result as Record<string, unknown>;
    if (
      typeof pairingId !== 'string' ||
      typeof displayName !== 'string' ||
      typeof enrollmentToken !== 'string' ||
      !/^qw_enr_[\w-]+$/.test(enrollmentToken) ||
      typeof expiresAt !== 'number'
    ) {
      throw new Error('Invalid enrollment response');
    }
    return { pairingId, displayName, enrollmentToken, expiresAt };
  }
  return result;
}

export function mountManagedLocalWorkerManagement(
  app: express.Application,
  options: {
    publicUrl: string;
    managementToken?: string;
    tenantId: string;
    actorId: string;
    authorized: (req: express.Request) => boolean;
  },
) {
  const { publicUrl, managementToken, tenantId, actorId, authorized } = options;
  const gateway = new URL(publicUrl);
  if (
    gateway.username ||
    gateway.password ||
    gateway.search ||
    gateway.hash ||
    gateway.pathname !== '/' ||
    !(
      gateway.protocol === 'https:' ||
      (gateway.protocol === 'http:' && isLoopbackBind(gateway.hostname))
    )
  ) {
    throw new Error('Invalid worker gateway origin');
  }

  const parse = express.json({ limit: '64kb', inflate: false });
  app.use(
    base,
    (req, res, next) => {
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
      const node = /^\/nodes\/[\w-]+$/.test(req.path);
      if (
        (req.method === 'GET' &&
          (req.path === '/nodes' || node || req.path === '/workspaces')) ||
        (req.method === 'DELETE' && node)
      ) {
        next();
        return;
      }
      let required: string[];
      let optional: string[] = [];
      if (req.method === 'PATCH' && node) {
        required = ['displayName'];
      } else if (req.method === 'POST' && req.path === '/enrollment-tokens') {
        required = [];
        optional = ['displayName'];
      } else if (
        req.method === 'POST' &&
        req.path === '/device-codes/approve'
      ) {
        required = ['userCode'];
        optional = ['displayName'];
      } else if (req.method === 'POST' && req.path === '/device-codes/deny') {
        required = ['userCode'];
      } else if (req.method === 'POST' && req.path === '/probe-directory') {
        required = ['nodeId', 'path'];
      } else if (req.method === 'POST' && req.path === '/workspaces') {
        required = ['nodeId', 'path'];
        optional = ['displayName', 'isolationClass', 'idempotencyKey'];
      } else {
        res.sendStatus(404);
        return;
      }
      parse(req, res, (error?: { status?: number }) => {
        if (error) {
          res.sendStatus(error.status ?? 400);
          return;
        }
        const input = req.body as Record<string, unknown> | undefined;
        if (
          !input ||
          Array.isArray(input) ||
          required.some((key) => typeof input[key] !== 'string') ||
          optional.some((key) => key in input && typeof input[key] !== 'string')
        ) {
          res.sendStatus(400);
          return;
        }
        res.locals['workerBody'] = JSON.stringify(input, [
          ...required,
          ...optional,
        ]);
        next();
      });
    },
    async (req, res) => {
      const body = res.locals['workerBody'] as string | undefined;
      const query =
        req.path === '/nodes' && req.query['includeRevoked'] === 'true'
          ? '?includeRevoked=true'
          : '';
      const signal = AbortSignal.timeout(30_000);
      try {
        const response = await fetch(
          `${gateway.origin}${base}${req.path}${query}`,
          {
            method: req.method,
            redirect: 'error',
            signal,
            headers: {
              'X-Qwen-Tenant-Id': tenantId,
              'X-Qwen-Actor-Id': actorId,
              ...(managementToken
                ? { 'X-Qwen-Management-Token': managementToken }
                : {}),
              ...(body ? { 'Content-Type': 'application/json' } : {}),
            },
            body,
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          res.status(response.status >= 400 ? response.status : 502).json({
            error: 'worker_gateway_request_failed',
          });
          return;
        }
        res.json(await gatewayJson(response, req.path, managementToken));
      } catch {
        res.sendStatus(signal.aborted ? 504 : 502);
      }
    },
  );
}
