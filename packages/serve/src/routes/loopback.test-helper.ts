/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import type { Express } from 'express';
import { onTestFinished } from 'vitest';

/** Match Supertest's IPv4 destination. An IPv6 wildcard can share a port with another IPv4 listener. */
export async function listenForRouteTest(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  return server;
}
