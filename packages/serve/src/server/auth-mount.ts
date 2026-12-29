/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import type { CredentialStore } from '../local-control/credentials.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import {
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  type RemoteOAuthRuntime,
} from '../remote-oauth/routes.js';
import { registerWebShellPairingRoutes } from '../routes/web-shell-pairing.js';

export interface MountHealthRoutesHandle {
  readonly exposeHealthPreAuth: boolean;
  register(app: Application): void;
}

export function mountPreAuthHealthRoute(
  app: Application,
  healthRoutes: MountHealthRoutesHandle,
  authenticate: RequestHandler,
  remoteOAuth: RemoteOAuthRuntime | undefined,
): boolean {
  const exposeHealthPreAuth = healthRoutes.exposeHealthPreAuth && !remoteOAuth;
  if (exposeHealthPreAuth) {
    app.use('/health', (req, res, next) => {
      if (listenerIdentityOf(req).kind !== 'primary') {
        authenticate(req, res, next);
        return;
      }
      next();
    });
    healthRoutes.register(app);
  }
  return exposeHealthPreAuth;
}

export function mountAuthGateAndHealth(params: {
  app: Application;
  webShellDir: string | undefined;
  credentials: CredentialStore;
  hostname: string;
  rateLimiter: RateLimiterInstance | undefined;
  remoteOAuth: RemoteOAuthRuntime | undefined;
  daemonLog: DaemonLogger | undefined;
  authenticate: RequestHandler;
  exposeHealthPreAuth: boolean;
  healthRoutes: MountHealthRoutesHandle;
}): void {
  const {
    app,
    webShellDir,
    credentials,
    hostname,
    rateLimiter,
    remoteOAuth,
    daemonLog,
    authenticate,
    exposeHealthPreAuth,
    healthRoutes,
  } = params;
  if (webShellDir) {
    registerWebShellPairingRoutes(app, credentials, hostname, rateLimiter, {
      allowPairing: remoteOAuth?.config.allowBearer !== false,
    });
  }
  registerRemoteOAuthPreAuthRoutes(app, remoteOAuth, {
    rateLimiter,
    daemonLog,
  });
  app.use(authenticate);
  if (rateLimiter) {
    app.use(rateLimiter.middleware);
  }
  if (!exposeHealthPreAuth) {
    healthRoutes.register(app);
  }
}

export { registerRemoteOAuthSessionRoutes, type RemoteOAuthRuntime };
