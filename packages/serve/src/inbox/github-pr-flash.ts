/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, readlink, symlink, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createPrBudget } from './github-pr-usage.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const REQUEST_BODY_TIMEOUT_MS = 10_000;
const SOCKET_PROBE_TIMEOUT_MS = 1000;
const MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const MAX_CONNECTIONS = 256;
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
const ALLOWED_REQUEST_KEYS = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'max_new_tokens',
  'top_k',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'reasoning_effort',
  'reasoning',
  'thinking',
  'thinking_budget',
  'enable_thinking',
  'chat_template_kwargs',
  'presence_penalty',
  'frequency_penalty',
  'stop',
  'n',
  'seed',
  'logprobs',
  'top_logprobs',
  'logit_bias',
  'functions',
  'function_call',
  'web_search_options',
  'user',
]);

function socketInUse() {
  return Object.assign(
    new Error('listen EADDRINUSE: Flash listener already active'),
    { code: 'EADDRINUSE' },
  );
}

function normalizeTimeout(value: number | undefined) {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_TIMEOUT_MS
    ? value
    : DEFAULT_REQUEST_TIMEOUT_MS;
}

async function probeSocket(path: string) {
  return new Promise<boolean>((resolve, reject) => {
    const socket = connect(path);
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
        resolve(false);
      else reject(error);
    });
  });
}

async function removeIfExists(path: string) {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function acquireStartupLock(socketPath: string) {
  const lockPath = `${socketPath}.lock`;
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; ; attempt++) {
    try {
      await symlink(token, lockPath);
      return async () => {
        const current = await readlink(lockPath).catch(() => undefined);
        if (current === token) await unlink(lockPath).catch(() => {});
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await readlink(lockPath).catch(() => '');
      const pid = Number(existing.split(':')[0]);
      let stale = false;
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (killError) {
          stale = (killError as NodeJS.ErrnoException).code === 'ESRCH';
        }
      } else {
        const info = await lstat(lockPath).catch(() => undefined);
        stale = !!info && Date.now() - info.mtimeMs > SOCKET_PROBE_TIMEOUT_MS;
      }
      if (!stale || attempt >= 1) throw socketInUse();
      await removeIfExists(lockPath);
    }
  }
}

async function clearStaleSocket(socketPath: string) {
  const stats = await lstat(socketPath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );
  if (!stats) return;
  if (stats.isSymbolicLink()) {
    if (await probeSocket(socketPath)) throw socketInUse();
    const target = await readlink(socketPath).catch(() => '');
    await removeIfExists(socketPath);
    if (
      target &&
      !target.includes('/') &&
      !target.includes('\\') &&
      target !== '.' &&
      target !== '..'
    ) {
      const targetPath = join(dirname(socketPath), target);
      const targetStats = await lstat(targetPath).catch(() => undefined);
      if (targetStats?.isSocket() && !(await probeSocket(targetPath))) {
        await removeIfExists(targetPath);
      }
    }
    return;
  }
  if (!stats.isSocket()) throw socketInUse();
  if (await probeSocket(socketPath)) throw socketInUse();
  await removeIfExists(socketPath);
}

async function closeServer(server: ReturnType<typeof createServer>) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

export async function listenPrFlash(
  directory: string,
  model: string,
  upstream: URL,
  apiKey: string,
  options: Parameters<typeof createPrBudget>[0] & {
    requestTimeoutMs?: number;
  },
) {
  const admit = createPrBudget(options);
  const socketPath = join(directory, 'model.sock');
  if (
    !model.trim() ||
    !apiKey ||
    upstream.protocol !== 'https:' ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw new Error('Invalid Flash route');
  if (Buffer.byteLength(socketPath, 'utf8') >= MAX_SOCKET_PATH_BYTES) {
    throw new Error('Flash socket path too long');
  }
  const requestTimeoutMs = normalizeTimeout(options.requestTimeoutMs);
  const bodyTimeoutMs = Math.min(requestTimeoutMs, REQUEST_BODY_TIMEOUT_MS);
  const target = new URL(upstream);
  target.pathname = target.pathname.replace(/\/$/, '') + '/chat/completions';
  const release = await acquireStartupLock(socketPath);
  try {
    await clearStaleSocket(socketPath);
    const server = createServer(async (req, res) => {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      let bodyTimedOut = false;
      try {
        if (
          req.method !== 'POST' ||
          req.url !== '/v1/chat/completions' ||
          req.headers['content-encoding']
        ) {
          res.writeHead(403).end();
          return;
        }
        const bodyTimer = setTimeout(() => {
          bodyTimedOut = true;
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(408).end(() => req.destroy());
          } else {
            req.destroy();
          }
        }, bodyTimeoutMs);
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_REQUEST_BODY_BYTES) {
              res.writeHead(413).end();
              return;
            }
            chunks.push(chunk);
          }
        } finally {
          clearTimeout(bodyTimer);
        }
        if (bodyTimedOut) return;
        const data: unknown = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        );
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          res.writeHead(403).end();
          return;
        }
        const entries = Object.entries(data);
        if (
          !('model' in data) ||
          data.model !== model ||
          entries.some(([key]) => !ALLOWED_REQUEST_KEYS.has(key))
        ) {
          res.writeHead(403).end();
          return;
        }
        const forwarded: Record<string, unknown> = { model };
        for (const [key, value] of entries) {
          if (key !== 'model') forwarded[key] = value;
        }
        const stream = forwarded['stream'] === true;
        const charge = admit(stream);
        if (!charge) {
          res.writeHead(429).end();
          return;
        }
        const deadline = new AbortController();
        const timer = setTimeout(() => {
          deadline.abort();
          res.destroy();
        }, requestTimeoutMs);
        let received = 0;
        let emptyBody = false;
        let upstreamBody = false;
        let failed = false;
        let settleFailed = false;
        let settleError: unknown;
        try {
          if (stream) {
            const existing = forwarded['stream_options'];
            Object.assign(forwarded, {
              stream_options: {
                ...(typeof existing === 'object' &&
                existing !== null &&
                !Array.isArray(existing)
                  ? existing
                  : {}),
                include_usage: true,
              },
            });
          }
          const response = await fetch(target, {
            method: 'POST',
            redirect: 'manual',
            signal: AbortSignal.any([controller.signal, deadline.signal]),
            headers: {
              authorization: `Bearer ${apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(forwarded),
          });
          if (!response.ok) {
            try {
              charge.refuse();
              res.writeHead(response.status || 502).end();
            } finally {
              if (response.body) {
                void response.body.cancel().catch(() => {});
              }
            }
            return;
          }
          if (!response.body) {
            charge.refuse();
            res.writeHead(502).end();
            return;
          }
          upstreamBody = true;
          const contentType = response.headers.get('content-type');
          const responseStream = contentType
            ? contentType.toLowerCase().includes('text/event-stream')
            : stream;
          charge.setStream(responseStream);
          res.setHeader(
            'content-type',
            contentType ??
              (responseStream ? 'text/event-stream' : 'application/json'),
          );
          const source = Readable.from(response.body);
          const counter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              received += chunk.length;
              callback(null, chunk);
            },
          });
          await pipeline(source, counter, charge.meter, res, { end: false });
          emptyBody = received === 0;
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          clearTimeout(timer);
          try {
            if (upstreamBody && received === 0) charge.refuse();
            else charge.finish();
          } catch (error) {
            if (!failed) {
              settleFailed = true;
              settleError = error;
            }
          }
        }
        if (settleFailed) throw settleError;
        if (emptyBody) {
          if (!res.headersSent && !res.destroyed) {
            res.removeHeader('content-type');
            res.writeHead(502).end();
          } else {
            res.destroy();
          }
          return;
        }
        res.end();
      } catch (error) {
        if (bodyTimedOut) return;
        if (res.headersSent || res.destroyed) res.destroy();
        else res.writeHead(error instanceof SyntaxError ? 400 : 502).end();
      }
    });
    server.maxConnections = MAX_CONNECTIONS;
    server.requestTimeout = REQUEST_BODY_TIMEOUT_MS;
    server.headersTimeout = REQUEST_BODY_TIMEOUT_MS;
    const actualName = `.${randomBytes(4).toString('hex')}`;
    server.listen(join(directory, actualName));
    await once(server, 'listening');
    try {
      await symlink(actualName, socketPath);
    } catch (error) {
      await closeServer(server);
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw socketInUse();
      throw error;
    }
    let stopping: Promise<void> | undefined;
    return () => {
      stopping ??= (async () => {
        await closeServer(server);
        const current = await readlink(socketPath).catch(() => undefined);
        if (current === actualName) await removeIfExists(socketPath);
      })();
      return stopping;
    };
  } finally {
    await release();
  }
}
