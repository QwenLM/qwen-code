/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from 'node:https';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import express, { type ErrorRequestHandler } from 'express';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import {
  allowOriginCors,
  allowOriginMatches,
  bearerAuth,
  createMutationGate,
  hostAllowlist,
  originIsExplicitlyAllowed,
  parseAllowOriginPatterns,
  type ParsedAllowOriginPatterns,
} from './auth.js';
import { tagListener } from './local-control/listener-identity.js';
import { registerDaemonUpdateRoutes } from './routes/daemon-update.js';
import {
  DAEMON_DISCOVERY_VERSION,
  buildDaemonDiscoveryManagedLocal,
  currentPidNamespace,
  removeDaemonDiscovery,
  removeDaemonToken,
  writeDaemonDiscovery,
} from './daemon-discovery.js';
import { consumeExecveProcessStartedAt } from './daemon-identity.js';
import { isDaemonLogFileOptedOut } from './daemon-logger.js';
import {
  canonicalHost,
  formatHostForAuthority,
  isLoopbackBind,
} from './loopback-binds.js';
import { mountManagedLocalDiagnostics } from './managed-local-diagnostics.js';
import { mountManagedLocalTelemetry } from './managed-local-telemetry.js';
import type { TeamAuth } from './managed-team-auth.js';
import { createTeamTickets } from './managed-team-tickets.js';
import { registerDaemonAuditRoute } from './routes/daemon-audit.js';
import {
  classifyUpgradeAuditRoute,
  createAccessAuditSink,
  installAccessAuditMiddleware,
} from './server/access-audit.js';
import { startWsAudit } from './server/ws-audit.js';
import {
  forwardManagedAcpUpgrade,
  forwardManagedTerminalUpgrade,
  isManagedAcpUpgradeRequest,
  isManagedTerminalUpgradePath,
  mountManagedLocalWeb,
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import {
  printRemoteQuickstart,
  tokenQrNoEffectReason,
} from './remote-quickstart.js';
import { getServeHost } from './host.js';
import { mountLazyRoutes } from './server/lazy-route.js';
import {
  installRemoteSelfOriginMiddleware,
  installSelfOriginStripMiddleware,
} from './server/self-origin.js';
import { normalizeServeListenHostname } from './serve-option-validation.js';
import type { ServingTlsFiles } from './serving-tls-options.js';
import { resolveWebShellDir } from './web-shell-resolver.js';
import { mountWebShellAssets } from './web-shell-static.js';

const MAX_PORT_RETRIES = 20;

export interface ManagedLocalGatewayOptions {
  port: number;
  hostname: string;
  token: string;
  teamAuth?: TeamAuth;
  dataDirectory: string;
  managedOnlyWorkspaces?: string[];
  team?: boolean;
  managedLocalWeb: Omit<ManagedLocalWebOptions, 'managedOnly'>;
  tlsFiles?: ServingTlsFiles;
  allowOrigins?: string[];
  expectedBoundAddress?: string;
  tokenQr?: boolean;
  webShellDir?: string;
  discoveryDir?: string;
  qwenCodeVersion?: string;
  /** Original process start time inherited across an in-place `execve` update. */
  processStartedAt?: string;
  restartForUpdate?: (
    launcher: string,
    recoveryStamp?: string,
  ) => Promise<void>;
  managedUpdate?: import('./managed-local-update.js').ManagedUpdate;
  daemonUpdateManualOnlyInstructions?: (
    latestVersion: string,
  ) => readonly string[];
}

export interface ManagedLocalGatewayHandle {
  url: string;
  port: number;
  server: HttpServer | HttpsServer;
  close(options?: { preserveDaemonToken?: boolean }): Promise<void>;
}

export function isAllowedLoopbackHost(
  host: string,
  hostname: string,
  port: number,
): boolean {
  const boundHost = formatHostForAuthority(hostname).toLowerCase();
  const allowed = new Set<string>([
    `localhost:${port}`,
    `127.0.0.1:${port}`,
    `[::1]:${port}`,
    `host.docker.internal:${port}`,
    `${boundHost}:${port}`,
  ]);
  if (port === 80 || port === 443) {
    allowed.add('localhost');
    allowed.add('127.0.0.1');
    allowed.add('[::1]');
    allowed.add('host.docker.internal');
    allowed.add(boundHost);
  }
  return allowed.has(host.toLowerCase());
}

function isSameLoopbackUpgradeOrigin(
  origin: string,
  scheme: 'http' | 'https',
  port: number,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== `${scheme}:`) return false;
  if (!isLoopbackBind(parsed.hostname)) return false;
  const effectivePort =
    parsed.port !== '' ? Number(parsed.port) : scheme === 'https' ? 443 : 80;
  return effectivePort === port;
}

function isAllowedUpgradeOrigin(input: {
  origin: string;
  host: string;
  scheme: 'http' | 'https';
  bindIsLoopback: boolean;
  port: number;
  allowedOrigins: ParsedAllowOriginPatterns;
}): boolean {
  if (input.origin === 'null') return false;
  if (originIsExplicitlyAllowed(input.allowedOrigins, input.origin)) {
    return true;
  }
  if (
    input.bindIsLoopback &&
    isSameLoopbackUpgradeOrigin(input.origin, input.scheme, input.port)
  ) {
    return true;
  }
  if (!input.host) return false;
  let authority = input.host.toLowerCase();
  if (input.scheme === 'http' && authority.endsWith(':80')) {
    authority = authority.slice(0, -3);
  } else if (input.scheme === 'https' && authority.endsWith(':443')) {
    authority = authority.slice(0, -4);
  }
  const normalizedOrigin = input.origin.toLowerCase();
  if (normalizedOrigin !== `${input.scheme}://${authority}`) {
    return false;
  }
  try {
    return new URL(input.origin).origin.toLowerCase() === normalizedOrigin;
  } catch {
    return false;
  }
}

function listenOnce(
  server: HttpServer | HttpsServer,
  port: number,
  hostname: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, hostname);
  });
}

async function listenWithBoundedRetry(
  server: HttpServer | HttpsServer,
  requestedPort: number,
  hostname: string,
): Promise<{ port: number; boundAddress: string }> {
  if (requestedPort === 0) {
    await listenOnce(server, 0, hostname);
  } else {
    let lastAttemptedPort = requestedPort;
    let bound = false;
    for (let attempt = 0; attempt < MAX_PORT_RETRIES; attempt++) {
      const candidatePort = requestedPort + attempt;
      if (candidatePort > 65535) break;
      lastAttemptedPort = candidatePort;
      try {
        await listenOnce(server, candidatePort, hostname);
        bound = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          continue;
        }
        throw error;
      }
    }
    if (!bound) {
      throw new Error(
        `Failed to bind ${hostname} on ports ${requestedPort}-${lastAttemptedPort}: all ports in use.`,
      );
    }
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine Managed gateway listening port.');
  }
  return { port: address.port, boundAddress: address.address };
}

/**
 * Starts the lightweight, pure Managed local gateway (`qwen serve --managed --managed-only`).
 *
 * Intentionally does NOT start `runQwenServe`, `WorkspaceRegistry`, legacy ACP
 * bridges, or `~/.qwen/projects` JSONL scanning. Every route is process-global
 * and gated behind mandatory bearer auth, Host/CORS checks, and private
 * loopback Java signing.
 */
export async function startManagedLocalGateway(
  options: ManagedLocalGatewayOptions,
): Promise<ManagedLocalGatewayHandle> {
  const consumedProcessStartedAt = consumeExecveProcessStartedAt();
  const inheritedProcessStartedAt =
    options.processStartedAt ?? consumedProcessStartedAt;
  if (
    !Number.isInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535
  ) {
    throw new Error('--port must be an integer from 0 to 65535.');
  }
  const token = options.token.trim();
  if (!token) {
    throw new Error('Front-door bearer token must not be empty.');
  }
  const dataDirectory = options.dataDirectory.trim();
  if (!dataDirectory) {
    throw new Error('Managed local data directory must not be empty.');
  }
  const webShellDir = options.webShellDir ?? resolveWebShellDir();
  if (!webShellDir) {
    throw new Error('The Managed distribution requires built WebShell assets.');
  }
  const listenHostname = normalizeServeListenHostname(options.hostname);
  const { teamAuth } = options;
  const origins = teamAuth ? [] : (options.allowOrigins ?? []);
  const allowedOrigins = parseAllowOriginPatterns(origins);
  const webShellFrameAncestors = origins.filter(
    (origin) =>
      origin.startsWith('chrome-extension://') ||
      origin.startsWith('moz-extension://'),
  );
  const tlsFiles = options.tlsFiles;
  const managedWebOptions: ManagedLocalWebOptions = {
    ...options.managedLocalWeb,
    dataDirectory,
    managedOnly: true,
    localUpdateAvailable: Boolean(options.restartForUpdate),
  };
  const java = parseManagedLocalJavaUrl(managedWebOptions.javaUrl);
  const qwenCodeVersion =
    options.qwenCodeVersion ??
    (await getServeHost()
      .getVersion()
      .catch(() => 'unknown'));

  const logPath = path.join(dataDirectory, 'logs', 'server.log');
  const accessAudit = createAccessAuditSink(
    isDaemonLogFileOptedOut() ? '' : logPath,
    { stderr: writeStderrLine },
  );
  const app = express();
  app.disable('x-powered-by');
  installAccessAuditMiddleware(app, accessAudit);
  let actualPort = options.port;
  const getPort = () => actualPort;

  const verifyAdmin = (credential: string): boolean => {
    if (!credential || credential === token) return false;
    try {
      const user = teamAuth?.resolve(credential);
      return (
        user?.enabled === true &&
        user.role === 'ADMIN' &&
        user.actorId === managedWebOptions.actorId
      );
    } catch {
      return false;
    }
  };
  const bindIsLoopback = isLoopbackBind(canonicalHost(options.hostname));
  const allowOrigin = (origin: string, host: string) =>
    isAllowedUpgradeOrigin({
      origin,
      host,
      scheme: tlsFiles ? 'https' : 'http',
      bindIsLoopback: !teamAuth && bindIsLoopback,
      port: actualPort,
      allowedOrigins,
    });
  app.use(hostAllowlist(options.hostname, getPort));
  if (teamAuth) {
    app.use((req, res, next) => {
      const { origin, host } = req.headers;
      if (origin !== undefined && !allowOrigin(origin, host ?? '')) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      next();
    });
    app.use('/team', teamAuth.router);
  } else {
    installSelfOriginStripMiddleware(app, getPort, options.hostname);
    installRemoteSelfOriginMiddleware(app, options.hostname, token);
    app.use(allowOriginCors(allowedOrigins, { includeAcpHeaders: true }));
  }

  const assets = express();
  assets.disable('x-powered-by');
  mountWebShellAssets(
    assets,
    webShellDir,
    webShellFrameAncestors,
    false,
    teamAuth ? 'team' : true,
  );
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      assets(req, res, next);
      return;
    }
    next();
  });

  // process-global: the inert, origin-bound sandbox shell is pre-auth in both modes.
  const mcpAppSandboxHandle = mountLazyRoutes(app, {
    match: (req) => /^\/mcp-app-sandbox\/?$/i.test(req.path),
    register: async (router) =>
      (await import('./mcp-app-sandbox.js')).mountMcpAppSandbox(
        router,
        (origin, req) => {
          if (allowOriginMatches(allowedOrigins, origin)) return true;
          const hostHeader = req.headers.host;
          if (!hostHeader) return false;
          const scheme =
            req.socket instanceof TLSSocket && req.socket.encrypted
              ? 'https'
              : 'http';
          try {
            return origin === new URL(`${scheme}://${hostHeader}`).origin;
          } catch {
            return false;
          }
        },
      ),
  });

  if (teamAuth) {
    if ((options.allowOrigins?.length ?? 0) > 0) {
      writeStderrLine(
        'qwen serve: --allow-origin has no effect with --team; team mode accepts same-origin requests only.',
      );
    }
    app.use(bearerAuth({ isOpen: () => false, verify: verifyAdmin }));
    const teamAuthorized = (req: express.Request) =>
      verifyAdmin(
        /^Bearer +([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '',
      );
    if (managedWebOptions.personalWorker) {
      managedWebOptions.personalWorker = {
        ...managedWebOptions.personalWorker,
        authorized: teamAuthorized,
      };
    }
    if (managedWebOptions.workerManagement) {
      managedWebOptions.workerManagement = {
        ...managedWebOptions.workerManagement,
        authorized: teamAuthorized,
      };
    }
  } else {
    app.use(bearerAuth(token));
  }
  registerDaemonAuditRoute(app, accessAudit, false);

  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  // process-global: liveness probe compatible with `qwen daemon status`
  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
  });

  // process-global: gateway capability summary
  app.get('/capabilities', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      mode: 'managed',
      managedOnly: true,
      ...(options.restartForUpdate ? { features: ['daemon_update'] } : {}),
    });
  });

  // process-global: lightweight read-only v1 contract for `qwen daemon status --detail` / `waitForDaemonReady`
  app.get('/daemon/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      v: 1,
      status: 'ok',
      daemon: {
        qwenCodeVersion,
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
      },
      issues: [],
    });
  });

  // process-global: scoped JSON body parser for `/daemon/update/*` so
  // `mountManagedLocalWeb` keeps exact raw byte bodies for HMAC signing.
  const updateJsonErrorHandler: ErrorRequestHandler = (
    err,
    _req,
    res,
    next,
  ) => {
    if (err && typeof err === 'object' && 'status' in err) {
      const status = (err as { status?: number }).status;
      if (status === 400 || status === 413) {
        res.status(status).json({
          error:
            status === 413
              ? 'Request body too large'
              : 'Invalid JSON request body',
        });
        return;
      }
    }
    next(err);
  };
  app.use(
    '/daemon/update',
    express.json({ limit: '16kb' }),
    updateJsonErrorHandler,
  );

  // process-global: self-update status, prepare, and restart routes
  registerDaemonUpdateRoutes(app, {
    currentVersion: qwenCodeVersion,
    // Team requests already passed the owner gate; the runtime token is not a team credential.
    runtimeToken: teamAuth ? undefined : token,
    restartForUpdate: options.restartForUpdate,
    managedUpdate: options.managedUpdate,
    manualOnlyInstructions: options.daemonUpdateManualOnlyInstructions,
    isolated: true,
    mutate: createMutationGate({
      tokenConfigured: true,
      requireAuth: true,
    }),
  });

  // process-global: lazy image proxy
  let disposeImageProxy: (() => Promise<void>) | undefined;
  let imageProxyClosed = false;
  mountLazyRoutes(app, {
    match: (req) => /^\/image-proxy\/?$/i.test(req.path),
    register: async (router) => {
      disposeImageProxy = (
        await import('./routes/image-proxy.js')
      ).registerImageProxyRoutes(router);
      if (imageProxyClosed) {
        await disposeImageProxy();
      }
    },
  });

  // process-global: Managed Web front door (/managed/boot, /managed/local-assets, /acp, /api/agent/web-shell/v1/**)
  const tickets = teamAuth ? createTeamTickets(verifyAdmin) : undefined;
  mountManagedLocalWeb(app, managedWebOptions, tickets?.observe);

  // process-global: read-only local Managed diagnostics (/managed/local/ops/status, /managed/local/ops/logs)
  mountManagedLocalDiagnostics(app, managedWebOptions);

  // process-global: read-only local Managed OTel per-request telemetry (/managed/local/telemetry/sessions/:sessionId)
  mountManagedLocalTelemetry(app, managedWebOptions);

  // process-global: catch-all JSON 404 (no legacy daemon routes exist)
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  const server = tlsFiles
    ? createHttpsServer({ cert: tlsFiles.cert, key: tlsFiles.key }, app)
    : createHttpServer(app);
  tagListener(server, { kind: 'primary' });

  const upgradedSockets = new Set<Duplex>();

  server.on('upgrade', (request, socket, head) => {
    const rawPath = (request.url ?? '').split('?', 1)[0] ?? '';
    const isTerminal = isManagedTerminalUpgradePath(rawPath);
    const isAcp = !isTerminal && isManagedAcpUpgradeRequest(request, true);
    const audit = startWsAudit(
      accessAudit,
      request,
      classifyUpgradeAuditRoute(request.url),
    );
    if (!isTerminal && !isAcp) {
      audit?.reject(404);
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const host = (request.headers.host ?? '').toLowerCase();
    if (
      bindIsLoopback &&
      !isAllowedLoopbackHost(host, options.hostname, actualPort)
    ) {
      audit?.reject(403);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    if (origin !== undefined && !allowOrigin(origin, host)) {
      audit?.reject(403);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (teamAuth) {
      const session = tickets?.consume(request, isTerminal);
      if (!session || !teamAuth.trackSocket(session, socket)) {
        audit?.reject(401);
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    if (isTerminal) {
      forwardManagedTerminalUpgrade(
        java,
        request,
        socket,
        head,
        upgradedSockets,
        audit,
      );
    } else {
      forwardManagedAcpUpgrade(
        java,
        request,
        socket,
        head,
        upgradedSockets,
        audit,
      );
    }
  });

  const bound = await listenWithBoundedRetry(
    server,
    options.port,
    listenHostname,
  );
  if (
    options.expectedBoundAddress !== undefined &&
    bound.boundAddress !== options.expectedBoundAddress
  ) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mcpAppSandboxHandle.stop();
    throw new Error(
      'trusted-local could not confirm the bound loopback address.',
    );
  }
  actualPort = bound.port;
  const versionLeasePromise =
    getServeHost().selfUpdate?.ensureManagedNpmVersionLease() ??
    Promise.resolve(null);

  const scheme = tlsFiles ? 'https' : 'http';
  const url = `${scheme}://${formatHostForAuthority(options.hostname)}:${actualPort}`;
  const workspacesRoot = path.join(dataDirectory, 'workspaces');

  let discoveryWritten = false;
  try {
    writeDaemonDiscovery(
      {
        v: DAEMON_DISCOVERY_VERSION,
        pid: process.pid,
        port: actualPort,
        hostname: options.hostname,
        url,
        workspaces: [workspacesRoot],
        startupWorkspaces: [workspacesRoot],
        managedOnlyWorkspaces: options.managedOnlyWorkspaces,
        primaryWorkspace: workspacesRoot,
        startedAt: inheritedProcessStartedAt ?? startedAtIso,
        ...(inheritedProcessStartedAt
          ? { serviceStartedAt: startedAtIso }
          : {}),
        auth: 'bearer',
        web: true,
        requireAuth: true,
        logPath,
        ...(accessAudit.getPath()
          ? { auditLogPath: accessAudit.getPath() }
          : {}),
        pidNamespace: currentPidNamespace(),
        managedLocal: buildDaemonDiscoveryManagedLocal({
          dataDirectory,
          approvalMode: options.managedLocalWeb.approvalMode,
          managedOnly: true,
          team: options.team,
          databaseEngine: options.managedLocalWeb.localOps?.databaseEngine,
          databaseTarget: options.managedLocalWeb.localOps?.databaseTarget,
          databasePasswordProtected:
            options.managedLocalWeb.localOps?.databasePasswordProtected,
        }),
      },
      options.discoveryDir,
    );
    discoveryWritten = true;
  } catch (error) {
    writeStderrLine(
      `qwen serve --managed --managed-only: failed to write daemon discovery record: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let discoveryCleaned = !discoveryWritten;
  const cleanupDiscovery = () => {
    if (discoveryCleaned) return;
    discoveryCleaned = true;
    try {
      removeDaemonDiscovery(actualPort, {
        dir: options.discoveryDir,
        expectedPid: process.pid,
      });
    } catch {
      // Best-effort removal on exit.
    }
  };
  if (discoveryWritten) {
    process.once('exit', cleanupDiscovery);
  }

  const tokenQrMode =
    options.tokenQr === false
      ? 'veto'
      : options.tokenQr === true
        ? 'force'
        : 'policy';
  const tokenQrNoEffect = tokenQrNoEffectReason({
    requested: tokenQrMode === 'force',
    webShellMounted: true,
    boundAddress: bound.boundAddress,
    generated: false,
  });
  if (tokenQrNoEffect) {
    writeStderrLine(tokenQrNoEffect);
  }
  if (!teamAuth)
    await printRemoteQuickstart({
      bind: options.hostname,
      boundAddress: bound.boundAddress,
      port: actualPort,
      tls: Boolean(tlsFiles),
      token,
      generated: false,
      web: true,
      tokenQrMode,
    });

  let closePromise: Promise<void> | undefined;
  return {
    url,
    port: actualPort,
    server,
    close(closeOptions) {
      closePromise ??= (async () => {
        imageProxyClosed = true;
        await teamAuth?.closeChat?.();
        process.off('exit', cleanupDiscovery);
        cleanupDiscovery();
        let tokenCleanupError: unknown;
        if (!closeOptions?.preserveDaemonToken) {
          try {
            removeDaemonToken(actualPort, process.pid, options.discoveryDir);
          } catch (error) {
            tokenCleanupError = error;
          }
        }
        const disposeImageProxyDone = disposeImageProxy?.();
        try {
          const cleanupDaemonUpdate = app.locals['cleanupDaemonUpdate'] as
            | (() => Promise<void>)
            | undefined;
          await (cleanupDaemonUpdate?.() ?? Promise.resolve());
          await versionLeasePromise
            .then((lease) => lease?.release())
            .catch(() => undefined);
          await mcpAppSandboxHandle.stop();
          for (const socket of upgradedSockets) {
            socket.destroy();
          }
          upgradedSockets.clear();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        } finally {
          await disposeImageProxyDone;
          await accessAudit.close();
        }
        if (tokenCleanupError !== undefined) throw tokenCleanupError;
      })();
      return closePromise;
    },
  };
}
