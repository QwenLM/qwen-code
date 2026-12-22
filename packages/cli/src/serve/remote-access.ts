/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import type { Socket } from 'node:net';
import type { Application } from 'express';
import { MutableOriginAllowlist, parseAllowOriginPatterns } from './auth.js';
import { PAIRING_LISTENER_MAX_CONNECTIONS } from './daemon-status.js';
import type { CredentialStore } from './local-control/credentials.js';
import { tagListener } from './local-control/listener-identity.js';
import {
  exactOrigins,
  RejectedOriginTracker,
  RemoteAccessError,
} from './primary-origin-approval.js';
import { SOCKET_KEEPALIVE_IDLE_MS } from './socket-keepalive.js';

export { RemoteAccessError };

export function remoteAccessInterfaces() {
  return Object.entries(networkInterfaces()).flatMap(
    ([interfaceName, entries]) =>
      (entries ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map(({ address }) => ({ interfaceName, address })),
  );
}

export interface RemoteAccessOptions {
  address?: string;
  port?: number;
  origins?: string[];
}

interface RemoteAccessCertificate {
  subject: string;
  issuer: string;
  fingerprintSha256: string;
  validTo: string;
}

interface ActiveEntrance {
  server: Server;
  sockets: Set<Socket>;
  url: string;
  address: string;
  port: number;
  token: string;
  generation: string;
  origins: string[];
  certificate?: RemoteAccessCertificate;
}

function compactDistinguishedName(name: string): string {
  return name
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(', ');
}

function parseCertificate(cert: Buffer): RemoteAccessCertificate {
  const parsed = new X509Certificate(cert);
  return {
    subject: compactDistinguishedName(parsed.subject),
    issuer: compactDistinguishedName(parsed.issuer),
    fingerprintSha256: parsed.fingerprint256,
    validTo: parsed.validTo,
  };
}

const LOCAL_ORIGINS = ['http://127.0.0.1:*', 'http://localhost:*'];

export class RemoteAccessService {
  #active?: ActiveEntrance;
  #transition: Promise<unknown> = Promise.resolve();
  #disposed = false;
  #rejectedOrigins = new RejectedOriginTracker();

  constructor(
    private readonly deps: {
      app: Application;
      credentials: CredentialStore;
      getPort(): number;
      attachWebSocket(server: Server): void;
      detachWebSocket(server: Server): void;
      tlsPaths?: { cert: string; key: string };
    },
  ) {}

  status() {
    const active = this.#active;
    return {
      active: Boolean(active),
      defaultPort: this.deps.getPort(),
      interfaces: remoteAccessInterfaces(),
      rejectedOrigins: this.#rejectedOrigins.snapshot(),
      ...(active
        ? {
            url: active.url,
            address: active.address,
            port: active.port,
            generation: active.generation,
            origins: active.origins,
            encrypted: Boolean(this.deps.tlsPaths),
            ...(active.certificate ? { certificate: active.certificate } : {}),
          }
        : {}),
    };
  }

  reveal() {
    return { ...this.status(), token: this.#active?.token };
  }

  enable(options: RemoteAccessOptions = {}) {
    return this.#serialize(async () => {
      if (this.#disposed)
        throw new RemoteAccessError(
          'daemon_draining',
          'The daemon is shutting down.',
        );
      if (this.#active) return this.status();
      this.#rejectedOrigins.clear();
      const interfaces = remoteAccessInterfaces();
      const address =
        options.address ??
        (interfaces.length === 1 ? interfaces[0]!.address : undefined);
      if (!address || !interfaces.some((entry) => entry.address === address)) {
        throw new RemoteAccessError(
          'select_interface',
          'Select a current network interface on this server.',
        );
      }
      const port = options.port ?? this.deps.getPort();
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RemoteAccessError(
          'invalid_port',
          'Port must be an integer between 0 and 65535.',
        );
      }
      const origins = exactOrigins(options.origins ?? []);
      const matcher = new MutableOriginAllowlist(
        parseAllowOriginPatterns([...LOCAL_ORIGINS, ...origins]),
      );
      const onRejectedOrigin = (origin: string) => {
        this.#rejectedOrigins.record(origin);
      };
      const tls = this.deps.tlsPaths;
      const tlsCert = tls ? readFileSync(tls.cert) : undefined;
      const server = tls
        ? createSecureServer(
            { cert: tlsCert!, key: readFileSync(tls.key) },
            this.deps.app,
          )
        : createServer(this.deps.app);
      const token = randomBytes(32).toString('base64url');
      const sockets = new Set<Socket>();
      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        // Same keepalive policy as the primary listener.
        socket.setKeepAlive(true, SOCKET_KEEPALIVE_IDLE_MS);
      });
      server.maxConnections = PAIRING_LISTENER_MAX_CONNECTIONS;
      server.headersTimeout = 10_000;
      server.requestTimeout = 30 * 60_000;
      server.keepAliveTimeout = 5000;
      tagListener(server, {
        kind: 'remote-access',
        allowedOrigins: matcher,
        onRejectedOrigin,
      });
      this.deps.credentials.setRemoteToken(token);
      try {
        this.deps.attachWebSocket(server);
        const certificate = tlsCert ? parseCertificate(tlsCert) : undefined;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, address, () => {
            server.removeListener('error', reject);
            const bound = server.address();
            if (!bound || typeof bound === 'string') {
              reject(new Error('Remote listener has no TCP address.'));
              return;
            }
            const url = new URL(
              `${tls ? 'https' : 'http'}://${address}:${bound.port}`,
            ).origin;
            matcher.add('self', url);
            tagListener(server, {
              kind: 'remote-access',
              authority: `${address}:${bound.port}`,
              origin: url,
              allowedOrigins: matcher,
              onRejectedOrigin,
            });
            this.#active = {
              server,
              sockets,
              url,
              address,
              port: bound.port,
              token,
              generation: randomUUID(),
              origins,
              ...(certificate ? { certificate } : {}),
            };
            resolve();
          });
        });
      } catch (error) {
        this.deps.credentials.setRemoteToken(undefined);
        this.deps.detachWebSocket(server);
        for (const socket of sockets) socket.destroy();
        if (server.listening) server.close();
        const code = (error as NodeJS.ErrnoException).code;
        throw new RemoteAccessError(
          code ?? 'enable_failed',
          error instanceof Error
            ? error.message
            : 'Could not open the remote listener.',
        );
      }
      server.on('error', () => {
        void this.disable().catch(() => {});
      });
      return this.status();
    });
  }

  updateOrigins(origins: string[]) {
    return this.#serialize(async () => {
      const active = this.#requireActive();
      const exact = exactOrigins(origins);
      const matcher = new MutableOriginAllowlist(
        parseAllowOriginPatterns([...LOCAL_ORIGINS, ...exact, active.url]),
      );
      active.origins = exact;
      tagListener(active.server, {
        kind: 'remote-access',
        authority: `${active.address}:${active.port}`,
        origin: active.url,
        allowedOrigins: matcher,
        onRejectedOrigin: (origin) => this.#rejectedOrigins.record(origin),
      });
      this.#rejectedOrigins.pruneAllowed(matcher);
      this.#disconnect(active);
      return this.status();
    });
  }

  dismissRejectedOrigin(origin: string) {
    return this.#serialize(async () => {
      this.#rejectedOrigins.dismiss(origin);
      return this.status();
    });
  }

  resetToken() {
    return this.#serialize(async () => {
      const active = this.#requireActive();
      active.token = randomBytes(32).toString('base64url');
      active.generation = randomUUID();
      this.deps.credentials.setRemoteToken(active.token);
      this.#disconnect(active);
      return this.reveal();
    });
  }

  disable() {
    return this.#serialize(async () => {
      const active = this.#active;
      this.deps.credentials.setRemoteToken(undefined);
      this.#rejectedOrigins.clear();
      if (!active) return this.status();
      const closed = new Promise<void>((resolve, reject) => {
        active.server.close((error) => (error ? reject(error) : resolve()));
      });
      this.deps.detachWebSocket(active.server);
      for (const socket of active.sockets) socket.destroy();
      await closed;
      this.#rejectedOrigins.clear();
      this.#active = undefined;
      return this.status();
    });
  }

  dispose() {
    this.#disposed = true;
    return this.disable();
  }

  #requireActive() {
    if (!this.#active)
      throw new RemoteAccessError('remote_access_off', 'Remote access is off.');
    return this.#active;
  }

  #disconnect(active: ActiveEntrance) {
    this.deps.detachWebSocket(active.server);
    for (const socket of active.sockets) socket.destroy();
    this.deps.attachWebSocket(active.server);
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#transition.then(operation);
    this.#transition = next.catch(() => {});
    return next;
  }
}
