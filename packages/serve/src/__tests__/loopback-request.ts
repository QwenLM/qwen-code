/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { Agent, createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Application } from 'express';
import supertest from 'supertest';
import { afterEach } from 'vitest';

// Supertest connects to 127.0.0.1 even when its default listener binds `::`.
// On macOS a different IPv4 listener can own the same port and answer instead.
export function listenOnLoopback(server: Server) {
  const listening = once(server, 'listening');
  // A bind failure before the first request must not surface as an
  // unattributed unhandled rejection; createConnection still handles it.
  void listening.catch(() => undefined);
  server.listen(0, '127.0.0.1');
  server.unref();
  // An explicit host binds asynchronously. Preserve Supertest's synchronous
  // request builder while delaying the first connection until its port exists.
  const agent = Object.assign(new Agent(), {
    createConnection(
      _options: unknown,
      done: (error: Error | null, socket?: Socket) => void,
    ) {
      void listening.then(() => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          done(new Error('Fixture listener closed before the request'));
          return;
        }
        done(null, connect(address.port, address.address));
      }, done);
    },
  });
  return { server, agent };
}

export function requestOnLoopback({
  server,
  agent,
}: ReturnType<typeof listenOnLoopback>) {
  if (server.listening) return supertest(server);
  return supertest
    .agent('http://127.0.0.1')
    .use((req: supertest.Test) => req.agent(agent));
}

export function createLoopbackRequest() {
  const listeners = new Map<Application, ReturnType<typeof listenOnLoopback>>();
  afterEach(async () => {
    for (const { server, agent } of listeners.values()) {
      agent.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    listeners.clear();
  });
  return (app: Application) => {
    let listener = listeners.get(app);
    if (!listener) {
      listener = listenOnLoopback(createServer(app));
      listeners.set(app, listener);
    }
    return requestOnLoopback(listener);
  };
}
