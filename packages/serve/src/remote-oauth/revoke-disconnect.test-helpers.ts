/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonLogger } from '../daemon-logger.js';
import { CredentialStore } from '../local-control/credentials.js';
import { resolveRemoteOAuthConfig } from './config.js';
import { createRemoteOAuthRuntime } from './routes.js';
import type { OAuthBrowserSessionRecord } from './types.js';

/** Shared across the HTTP/SSE and WebSocket revocation-disconnect suites. */
export function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for event')),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function cookieOf(cookieValue: string): string {
  return `qwen_session=${cookieValue}`;
}

export interface OAuthTestFixture {
  runtime: ReturnType<typeof createRemoteOAuthRuntime>;
  credentials: CredentialStore;
  createSession: () => {
    cookieValue: string;
    session: OAuthBrowserSessionRecord;
  };
}

/**
 * The transport-independent OAuth fixture: a single GitHub provider, a
 * runtime, a bearer CredentialStore wrapping its authenticator, and a
 * createSession helper. Each suite mounts its own server/routes on top.
 */
export function createOAuthTestFixture(
  origin: string,
  bearerToken: string,
  daemonLog?: DaemonLogger,
): OAuthTestFixture {
  const config = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin: origin,
    allowBearer: true,
    persistSessions: false,
    providers: [
      {
        id: 'github',
        type: 'github',
        clientId: 'cid',
        clientSecret: 'csec',
        allowedSubjects: ['42'],
      },
    ],
  })!;
  const runtime = createRemoteOAuthRuntime({ config, daemonLog });
  const credentials = new CredentialStore(bearerToken, runtime.authenticator);
  const createSession = () =>
    runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });
  return { runtime, credentials, createSession };
}
