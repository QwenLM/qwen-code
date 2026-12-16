/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { Socket } from 'node:net';
import type { Application } from 'express';
import type { SleepInhibitorHandle } from '@qwen-code/qwen-code-core';
import { sleepInhibitor } from '@qwen-code/qwen-code-core/services/sleepInhibitor.js';
import type { MutableOriginAllowlist } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { PAIRING_LISTENER_MAX_CONNECTIONS } from '../daemon-status.js';
import type { CredentialStore } from './credentials.js';
import { tagListener } from './listener-identity.js';
import { enableSocketKeepalive } from '../socket-keepalive.js';
import {
  isLanIpv4,
  isSoftwareNetwork,
  listLanCandidates,
  selectLanAddress,
  type LanCandidate,
} from './lan-interfaces.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from '@qwen-code/serve/support/utils/stdioHelpers.js';

/** Key under which the LAN origin is registered in the mutable CORS allowlist. */
const CORS_KEY = 'local-control';
const HEADERS_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30 * 60_000;

interface PairingToken {
  readonly id: string;
  readonly secret: string;
}

export interface LocalControlStatus {
  active: boolean;
  /**
   * Paired URL, token in the fragment. Present only while active.
   *
   * The fragment is deliberate: fragments are not sent to the server, do not
   * appear in access logs, and are not carried on cross-origin navigations, so
   * the pairing secret stays client-side after the scan.
   */
  url?: string;
  /**
   * True while active when the pairing `url` was withheld from THIS response
   * because the caller lacked operator authority. The URL is printed to the
   * daemon terminal instead; UIs should point the operator there rather than
   * render an empty pairing block.
   */
  urlRedacted?: boolean;
  interfaceName?: string;
  address?: string;
  port?: number;
  sleepInhibited?: boolean;
  /**
   * Whether the LAN listener is TLS-terminated. Surfaced because the UI's
   * safety line ("Trusted Wi-Fi · Unencrypted · …") has to tell the truth
   * about the specific session rather than assume the common case.
   */
  encrypted?: boolean;
}

export interface LocalControlEnableOptions {
  /** Which LAN address to expose, when the host has more than one. */
  address?: string;
  /**
   * Set only by the CLI's `--local-control-address` path: the named address
   * is recorded as the daemon's standing explicit grant (#14136) so the Web
   * Shell card can re-enable it after a disable. The HTTP enable route
   * refuses non-candidate addresses that do not match this grant, so the
   * opt-in stays bound to operator provenance rather than to the shape of a
   * caller-supplied string.
   */
  allowExplicitAddress?: boolean;
  /**
   * Path + query the QR should open, e.g. `/?workspace=%2Fsrc%2Fapp`. Lets the
   * phone land on the session the operator was looking at rather than the
   * daemon root — the CLI path always advertised the root.
   */
  target?: string;
}

export class InvalidLocalControlTargetError extends Error {
  readonly code = 'invalid_local_control_target';
  constructor() {
    super('Local Control target must be a valid URL target.');
    this.name = 'InvalidLocalControlTargetError';
  }
}

export type LocalControlBindErrorCode =
  | 'address_in_use'
  | 'bind_denied'
  | 'invalid_address';

export class LocalControlBindError extends Error {
  constructor(
    readonly code: LocalControlBindErrorCode,
    readonly errno: string,
    message: string,
    cause: Error,
  ) {
    super(message, { cause });
    this.name = 'LocalControlBindError';
  }
}

export interface LocalControlServiceDeps {
  /** The same Express app the primary listener serves. */
  app: Application;
  /** Credential store the LAN listener's pairing token is registered in. */
  credentials: CredentialStore;
  /** CORS allowlist the LAN origin is added to while active. */
  originAllowlist: MutableOriginAllowlist;
  /** Attach/detach the ACP WebSocket upgrade listener to the LAN server. */
  attachWebSocket(server: Server): void;
  detachWebSocket(server: Server): void;
  /** Primary listener port to try first for the LAN listener. */
  getPort(): number;
  daemonLog?: Pick<DaemonLogger, 'warn'>;
  /**
   * `--tls-cert` / `--tls-key` paths, when the daemon was started with them.
   *
   * The LAN listener has to match the daemon's transport. Serving plaintext
   * off a daemon the operator deliberately put behind TLS would quietly
   * downgrade the surface that is by definition the *more* exposed of the two,
   * and the advertised origin would not match what the browser sees.
   *
   * Read at enable time rather than captured at boot so a certificate renewed
   * while the daemon was running is picked up by the next pairing.
   */
  tlsPaths?: { cert: string; key: string };
}

/**
 * Owns the LAN listener, its credential, and its sleep assertion.
 *
 * This is the whole of what `local_control.rs` did, minus the proxying. The
 * Rust file bound a LAN socket and forwarded bytes to the loopback daemon,
 * rewriting `Host`, `Origin`, `Authorization`, and `Sec-WebSocket-Protocol` on
 * the way through — all of it compensation for one fact: `qwen serve` fixed
 * its bind address at startup and could not add a listener later.
 *
 * Here the second listener serves the same Express app directly. There are no
 * bytes to rewrite because there is no hop: the request arrives at the daemon
 * already, and the checks the proxy performed by rewriting are performed by
 * the middleware the app already has, scoped by listener identity.
 */
export class LocalControlService {
  readonly #deps: LocalControlServiceDeps;
  #server: Server | undefined;
  #sockets = new Set<Socket>();
  #token: PairingToken | undefined;
  #selected: LanCandidate | undefined;
  #port: number | undefined;
  #sleep: SleepInhibitorHandle | undefined;
  #url: string | undefined;
  #grantedExplicitCandidate: LanCandidate | undefined;
  #transition: Promise<void> = Promise.resolve();

  constructor(deps: LocalControlServiceDeps) {
    this.#deps = deps;
  }

  get active(): boolean {
    return this.#server !== undefined;
  }

  /**
   * The out-of-candidate-list address the operator granted via
   * `--local-control-address`, recorded when that enable succeeds. Survives
   * disable: the grant is the daemon-start decision, not the session's. A
   * later successful enable on a DIFFERENT address supersedes it — the
   * operator's newer choice outranks the startup one. The HTTP enable route
   * admits only automatic candidates or this address.
   */
  get grantedExplicitCandidate(): LanCandidate | undefined {
    return this.#grantedExplicitCandidate;
  }

  status(): LocalControlStatus {
    if (
      !this.#server ||
      !this.#token ||
      !this.#selected ||
      this.#port === undefined
    ) {
      return { active: false };
    }
    return {
      active: true,
      url: this.#url,
      interfaceName: this.#selected.interfaceName,
      address: this.#selected.address,
      port: this.#port,
      sleepInhibited: this.#sleep !== undefined && sleepInhibitor.isRunning(),
      encrypted: this.#deps.tlsPaths !== undefined,
    };
  }

  /**
   * Bring the LAN listener up. Enabling while already active is a no-op that
   * returns the existing status rather than re-minting: a second scan of the
   * same QR must keep working, and silently invalidating the token the user is
   * mid-pairing with would be indistinguishable from a bug.
   */
  async enable(
    options: LocalControlEnableOptions = {},
  ): Promise<LocalControlStatus> {
    return this.#serialize(() => this.#enable(options));
  }

  async #enable(
    options: LocalControlEnableOptions,
  ): Promise<LocalControlStatus> {
    if (this.active) return this.status();

    const selected = selectLanAddress(options.address);
    const target = resolveLocalControlTarget(options.target);
    const token = mintPairingToken();
    const tls = this.#deps.tlsPaths;
    const scheme = tls ? 'https' : 'http';
    const endpointFor = (port: number) => {
      const authority = `${selected.address}:${port}`;
      return {
        port,
        authority,
        origin: new URL(`${scheme}://${authority}`).origin,
        url: buildPairedUrl(scheme, authority, token.secret, target),
      };
    };
    const server = tls
      ? createSecureServer(
          { cert: readFileSync(tls.cert), key: readFileSync(tls.key) },
          this.#deps.app,
        )
      : createServer(this.#deps.app);
    server.maxConnections = PAIRING_LISTENER_MAX_CONNECTIONS;
    // Same keepalive policy as the primary listener: pairing clients sit
    // behind NATs that silently drop idle flows.
    enableSocketKeepalive(server);
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    // Whole-request budget. A trickling body holds its connection slot for as
    // long as `requestTimeout` allows, and slots are consumed pre-auth: with
    // no budget an unauthenticated LAN client could hold all
    // `PAIRING_LISTENER_MAX_CONNECTIONS` slots open indefinitely and starve the listener
    // (`headersTimeout` covers only the header phase, `keepAliveTimeout` only
    // idle sockets — a slow body is neither). 30 minutes bounds that class
    // while still covering a phone trickling a large workspace file over slow
    // Wi-Fi (this listener serves the same Express app as the primary one,
    // upload routes included).
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    // Tag before listening. Identity must be resolvable by the first request,
    // and a request can arrive between `listen()` resolving and the next line
    // of this function running.
    tagListener(server, { kind: 'local-control' });

    // closeAllConnections() does not reach sockets detached by an upgrade;
    // track them so disable() cannot hang on a paired ACP peer that never
    // answers close (same sweep as the primary listener and remote-access).
    const sockets = new Set<Socket>();
    this.#sockets = sockets;
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });

    // Register the credential before the socket accepts anything. The origin
    // and final listener identity are installed synchronously in `listening`,
    // once the OS-assigned endpoint is authoritative.
    this.#deps.credentials.addPairingToken(token.id, token.secret);
    const bind = (port: number) =>
      listen(server, port, selected.address, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error(
            'Local Control listener did not expose a TCP address.',
          );
        }
        const endpoint = endpointFor(address.port);
        this.#deps.originAllowlist.add(CORS_KEY, endpoint.origin);
        tagListener(server, {
          kind: 'local-control',
          authority: endpoint.authority,
          origin: endpoint.origin,
        });
        return endpoint;
      });

    const preferredPort = this.#deps.getPort();
    let endpoint: ReturnType<typeof endpointFor>;
    try {
      this.#deps.attachWebSocket(server);
      try {
        endpoint = await bind(preferredPort);
      } catch (error) {
        if (
          !(error instanceof LocalControlBindError) ||
          error.errno !== 'EADDRINUSE'
        ) {
          throw error;
        }

        endpoint = await bind(0);
        const message =
          'Local Control preferred port is in use (EADDRINUSE); listening on an available port instead';
        try {
          if (this.#deps.daemonLog) {
            this.#deps.daemonLog.warn(message, { errno: error.errno });
          } else {
            writeStderrLineSafe(`qwen serve: ${message}`);
          }
        } catch {
          // A closed log sink must not roll back a successfully bound listener.
          writeStderrLineSafe(`qwen serve: ${message}`);
        }
      }
    } catch (error) {
      this.#deps.detachWebSocket(server);
      this.#deps.credentials.revokePairingToken(token.id);
      this.#deps.originAllowlist.remove(CORS_KEY);
      if (server.listening) await close(server, sockets);
      throw error;
    }

    server.on('error', (error) => {
      writeStderrLine(
        `qwen serve: Local Control listener error: ${error.message}`,
      );
    });
    this.#server = server;
    this.#token = token;
    this.#selected = selected;
    this.#port = endpoint.port;
    this.#url = endpoint.url;
    if (
      options.allowExplicitAddress === true &&
      !listLanCandidates().some((c) => c.address === selected.address)
    ) {
      this.#grantedExplicitCandidate = selected;
    } else if (
      // While the grant stands, any process that can reach the trusted
      // primary listener can re-post the named address — by construction the
      // operator's most exposed one. Only an address the caller NAMED is the
      // operator's later choice and revokes that admission; an address-less
      // enable auto-picks, and that fallback must not supersede the
      // daemon-start grant (#14140).
      options.address !== undefined &&
      this.#grantedExplicitCandidate !== undefined &&
      this.#grantedExplicitCandidate.address !== selected.address
    ) {
      this.#grantedExplicitCandidate = undefined;
    }
    // Warn only now that the enable actually produced a live listener —
    // earlier placement recorded an exposure on enable attempts that then
    // failed (bad target, EADDRINUSE) and never existed. A selected address
    // outside RFC 1918/3927, or one on a VPN/tunnel or virtual interface,
    // can only have come from the explicit opt-in (#14136): automatic
    // candidates are pre-filtered by isLanIpv4 and isSoftwareNetwork.
    // Surface it loudly rather than letting the pairing look routine.
    if (!isLanIpv4(selected.address)) {
      writeStderrLineSafe(
        `qwen serve: WARNING: Local Control address ${selected.address} is outside RFC 1918 private / RFC 3927 link-local space. ` +
          'It was accepted only because it was named explicitly — advertise it only on a network you trust.',
      );
    } else if (isSoftwareNetwork(selected.interfaceName)) {
      writeStderrLineSafe(
        `qwen serve: WARNING: Local Control address ${selected.address} is on ${selected.interfaceName}, a VPN/tunnel or virtual interface. ` +
          'It was accepted only because it was named explicitly — advertise it only on a network you trust.',
      );
    }
    // Best-effort, and reported as such: the core inhibitor no-ops on headless
    // SSH sessions and on hosts without a usable backend. A phone losing its
    // session to a sleeping laptop should be explainable from the status, so
    // `sleepInhibited` reflects what actually happened rather than intent.
    this.#sleep = sleepInhibitor.acquire('Qwen Code Local Control is active');
    return this.status();
  }

  /**
   * Take the LAN listener down and invalidate its credential.
   *
   * Revocation happens first and unconditionally. If closing the socket fails
   * or hangs, the outcome is a listener that accepts connections no credential
   * can authenticate — inert. The reverse order would leave a live, reachable
   * listener with a valid token if teardown failed partway.
   */
  async disable(): Promise<LocalControlStatus> {
    return this.#serialize(() => this.#disable());
  }

  async #disable(): Promise<LocalControlStatus> {
    const server = this.#server;
    const token = this.#token;
    this.#server = undefined;
    this.#token = undefined;
    this.#selected = undefined;
    this.#port = undefined;
    this.#url = undefined;

    if (token) this.#deps.credentials.revokePairingToken(token.id);
    this.#deps.originAllowlist.remove(CORS_KEY);
    this.#sleep?.release();
    this.#sleep = undefined;

    if (server) {
      this.#deps.detachWebSocket(server);
      await close(server, this.#sockets);
    }
    return { active: false };
  }

  /**
   * Called from the daemon's drain path. Local Control must not outlive the
   * daemon that owns it: a listener surviving drain would hold the port and
   * keep answering with a token nothing can revoke anymore.
   */
  async dispose(): Promise<void> {
    await this.disable();
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#transition;
    let release!: () => void;
    this.#transition = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function mintPairingToken(): PairingToken {
  const secret = randomBytes(32).toString('base64url');
  return { id: randomUUID(), secret };
}

function buildPairedUrl(
  scheme: string,
  authority: string,
  secret: string,
  target?: LocalControlTarget,
): string {
  const url = new URL(`${scheme}://${authority}`);
  if (target) {
    url.pathname = target.pathname;
    url.search = target.search;
  }
  url.hash = `token=${encodeURIComponent(secret)}`;
  return url.toString();
}

interface LocalControlTarget {
  pathname: string;
  search: string;
}

function resolveLocalControlTarget(
  target: string | undefined,
): LocalControlTarget | undefined {
  if (!target) return undefined;
  try {
    // Resolve against a disposable origin, then retain only path and query so
    // an absolute or protocol-relative target cannot redirect the pairing URL.
    const resolved = new URL(target, 'http://local-control.invalid');
    return { pathname: resolved.pathname, search: resolved.search };
  } catch {
    throw new InvalidLocalControlTargetError();
  }
}

function listen<T>(
  server: Server,
  port: number,
  host: string,
  initialize: () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(normalizeBindError(error));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      try {
        resolve(initialize());
      } catch (error) {
        reject(error);
      }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      reject(
        normalizeBindError(
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
    }
  });
}

function normalizeBindError(error: Error): Error {
  const errno = (error as NodeJS.ErrnoException).code;
  switch (errno) {
    case 'EADDRINUSE':
      return new LocalControlBindError(
        'address_in_use',
        errno,
        'The selected Local Control address is already in use. Release the conflicting listener and try again.',
        error,
      );
    case 'EACCES':
    case 'EPERM':
      return new LocalControlBindError(
        'bind_denied',
        errno,
        'Local Control does not have permission to bind the selected address. Check system network permissions and try again.',
        error,
      );
    case 'EADDRNOTAVAIL':
    case 'EINVAL':
      return new LocalControlBindError(
        'invalid_address',
        errno,
        'The selected Local Control address is no longer available. Refresh the network selection and try again.',
        error,
      );
    default:
      return error;
  }
}

function close(server: Server, sockets: Set<Socket>): Promise<void> {
  return new Promise((resolve) => {
    // `closeAllConnections` cuts keep-alive sockets that `close()` alone would
    // wait on indefinitely. Without it, disable() would resolve only once the
    // phone happened to disconnect. Upgraded sockets are detached from that
    // sweep, so destroy the tracked survivors as well.
    server.closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.close(() => resolve());
  });
}
