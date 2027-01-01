/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// In-sandbox TCP -> Unix-socket bridge for the host-owned model proxy.
//
// The shipped CLI's OpenAI provider speaks HTTP to a baseURL; the host proxy
// listens on a Unix socket bind-mounted at /proxy/model.sock so the sandbox
// never gets a route off the host. Loopback is already up inside bwrap's
// unshared netns, so a loopback-only listener bridges the two without widening
// the network boundary. The host still owns the upstream, the key and the
// per-round token revocation.
import { connect, createServer } from 'node:net';
import { writeFileSync } from 'node:fs';

const [portArg, socketPath, readyPath] = process.argv.slice(2);
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`invalid bridge port: ${portArg}`);
  process.exit(1);
}
if (typeof socketPath !== 'string' || !socketPath.startsWith('/')) {
  console.error('bridge socket path must be absolute');
  process.exit(1);
}

const server = createServer((client) => {
  const upstream = connect(socketPath);
  client.pipe(upstream);
  upstream.pipe(client);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
});
server.on('error', (error) => {
  console.error(`bridge listen failed: ${error.code ?? error.message}`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  // Readiness is signalled inside the sandbox tmpfs; the wrapper waits for it
  // before starting the workload, so a failed bridge fails the round closed.
  writeFileSync(readyPath, '');
});
