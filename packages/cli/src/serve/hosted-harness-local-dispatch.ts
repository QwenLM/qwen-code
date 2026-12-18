/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import type * as net from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import type { Application } from 'express';

export interface HostedHarnessLocalRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Buffer | string | null;
  readonly signal?: AbortSignal;
}

export interface HostedHarnessLocalResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

export type HostedHarnessLocalDispatch = (
  request: HostedHarnessLocalRequest,
) => Promise<HostedHarnessLocalResponse>;

class MemorySocket extends Duplex {
  readonly remoteAddress = '127.0.0.1';
  readonly remoteFamily = 'IPv4';
  readonly remotePort = 0;
  readonly localAddress = '127.0.0.1';
  readonly localPort = 0;

  constructor(
    private readonly inbound: PassThrough,
    private readonly outbound: PassThrough,
  ) {
    super();
    this.inbound.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) this.inbound.pause();
    });
    this.inbound.once('end', () => {
      this.push(null);
    });
    this.inbound.once('close', () => {
      if (!this.destroyed && !this.readableEnded) {
        this.destroy();
      }
    });
    this.inbound.once('error', (error) => {
      this.destroy(error);
    });
  }

  setTimeout(): this {
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  address(): net.AddressInfo {
    return { address: '127.0.0.1', family: 'IPv4', port: 0 };
  }

  override _read(): void {
    this.inbound.resume();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.outbound.destroyed) {
      callback(new Error('Local dispatch socket closed'));
      return;
    }
    this.outbound.write(chunk, encoding, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.outbound.end(callback);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.inbound.destroy();
    this.outbound.destroy();
    callback(error);
  }
}

function createMemorySocketPair(): {
  clientSocket: MemorySocket;
  serverSocket: MemorySocket;
} {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  return {
    clientSocket: new MemorySocket(serverToClient, clientToServer),
    serverSocket: new MemorySocket(clientToServer, serverToClient),
  };
}

/**
 * Dispatches HTTP requests directly into an Express application over an
 * unbound in-memory `http.Server` and paired `Duplex` streams, without opening
 * any TCP listener or OS socket.
 */
export function createHostedHarnessLocalDispatch(
  app: Application,
  options: {
    readonly token: string;
    readonly host: () => string;
  },
): HostedHarnessLocalDispatch {
  const server = http.createServer(app);
  // Keep long-running local requests (such as 10-minute package preparations)
  // free of Node's default 5-minute server request timeout.
  server.requestTimeout = 0;

  return (request: HostedHarnessLocalRequest) =>
    new Promise<HostedHarnessLocalResponse>((resolve, reject) => {
      if (request.signal?.aborted) {
        reject(request.signal.reason ?? new Error('Aborted'));
        return;
      }
      const { clientSocket, serverSocket } = createMemorySocketPair();
      const body =
        request.body === undefined || request.body === null
          ? undefined
          : typeof request.body === 'string'
            ? Buffer.from(request.body, 'utf8')
            : request.body;
      const headers: Record<string, string> = {};
      if (request.headers) {
        for (const [name, value] of Object.entries(request.headers)) {
          headers[name.toLowerCase()] = value;
        }
      }
      headers['authorization'] = `Bearer ${options.token}`;
      headers['host'] = options.host();
      headers['connection'] = 'close';
      headers['x-qwen-local-dispatch'] = '1';
      delete headers['transfer-encoding'];
      if (body !== undefined) {
        headers['content-length'] = String(body.byteLength);
      }

      let settled = false;
      const cleanup = () => {
        if (request.signal) {
          request.signal.removeEventListener('abort', onAbort);
        }
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        clientSocket.destroy();
        serverSocket.destroy();
        reject(error);
      };
      const onAbort = () => {
        fail(request.signal?.reason ?? new Error('Aborted'));
      };
      if (request.signal) {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      const clientRequest = http.request(
        {
          method: request.method,
          path: request.path,
          headers,
          createConnection: () => {
            server.emit('connection', serverSocket);
            return clientSocket as unknown as net.Socket;
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.once('error', fail);
          response.once('aborted', () => fail(new Error('Response aborted')));
          response.once('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const responseHeaders: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers)) {
              if (typeof value === 'string') {
                responseHeaders[name.toLowerCase()] = value;
              } else if (Array.isArray(value) && value.length > 0) {
                responseHeaders[name.toLowerCase()] = value.join(', ');
              }
            }
            resolve({
              status: response.statusCode ?? 500,
              headers: responseHeaders,
              body:
                chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks),
            });
          });
        },
      );
      clientRequest.once('error', fail);
      clientRequest.end(body);
    });
}
