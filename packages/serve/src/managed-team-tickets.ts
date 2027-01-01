/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';

const acp = '/api/agent/web-shell/v1/acp/ticket';
const terminal = '/api/agent/web-shell/v1/sessions/terminal-ticket';

export function createTeamTickets(verifyAdmin: (token: string) => boolean) {
  const pending = new Map<
    string,
    { token: string; expires: number; timer: NodeJS.Timeout }
  >();

  function observe(
    req: IncomingMessage,
    response: IncomingMessage,
    path: string,
  ) {
    if (
      req.method !== 'POST' ||
      response.statusCode !== 200 ||
      (path !== acp && path !== terminal)
    )
      return;
    const token = /^Bearer +([^\s]+)$/i.exec(
      req.headers.authorization ?? '',
    )?.[1];
    if (!token) return;
    let size = 0;
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 4096) chunks.push(chunk);
    });
    response.once('end', () => {
      if (size > 4096 || !verifyAdmin(token)) return;
      let payload: { ticket?: unknown; expiresInSeconds?: unknown } | null;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return;
      }
      const { ticket, expiresInSeconds: ttl } = payload ?? {};
      if (
        typeof ticket !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(ticket) ||
        typeof ttl !== 'number' ||
        !Number.isInteger(ttl) ||
        ttl <= 0
      )
        return;
      const key = `${path}:${ticket}`;
      if (pending.size >= 1024 || pending.has(key)) return;
      const lifetime = Math.min(ttl, 30) * 1000;
      pending.set(key, {
        token,
        expires: Date.now() + lifetime,
        timer: setTimeout(() => pending.delete(key), lifetime).unref(),
      });
    });
  }

  function consume(req: IncomingMessage, isTerminal: boolean) {
    const protocol = req.headers['sec-websocket-protocol'] ?? '';
    const ticket = /^qwen-ws,\s*qwen-bearer\.([A-Za-z0-9_-]{1,128})$/.exec(
      protocol,
    )?.[1];
    if (!ticket || req.method !== 'GET') return;
    const key = `${isTerminal ? terminal : acp}:${ticket}`;
    const binding = pending.get(key);
    if (!binding || binding.expires <= Date.now()) return;
    const auth = req.headers.authorization;
    if (
      auth !== undefined &&
      /^Bearer +([^\s]+)$/i.exec(auth)?.[1] !== binding.token
    )
      return;
    clearTimeout(binding.timer);
    pending.delete(key);
    return verifyAdmin(binding.token) ? binding.token : undefined;
  }

  return { observe, consume };
}
