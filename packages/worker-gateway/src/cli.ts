#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkerGateway } from './gateway-server.js';
import type { WorkerGatewayConfig } from './types.js';

function envString(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback?: string,
): string | undefined {
  const val = env[name]?.trim();
  return val && val.length > 0 ? val : fallback;
}

function envPort(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = envString(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port for ${name}: "${raw}"`);
  }
  return parsed;
}

function envPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
): number | undefined {
  const raw = envString(env, name);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${name}: "${raw}"`);
  }
  return parsed;
}

export function buildConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): WorkerGatewayConfig {
  const providerToken = envString(env, 'WORKER_GATEWAY_PROVIDER_TOKEN');
  if (!providerToken) {
    throw new Error(
      'WORKER_GATEWAY_PROVIDER_TOKEN environment variable is required.',
    );
  }
  const dbPath =
    envString(env, 'WORKER_GATEWAY_DB_PATH') ??
    path.resolve(process.cwd(), 'worker-gateway.db');

  const javaBaseUrl = envString(env, 'WORKER_GATEWAY_JAVA_API_URL');
  const javaOperatorToken = envString(
    env,
    'WORKER_GATEWAY_JAVA_OPERATOR_TOKEN',
  );
  const javaOperatorHeader = envString(
    env,
    'WORKER_GATEWAY_JAVA_OPERATOR_HEADER',
  );
  if (Boolean(javaBaseUrl) !== Boolean(javaOperatorToken)) {
    throw new Error(
      'WORKER_GATEWAY_JAVA_API_URL and WORKER_GATEWAY_JAVA_OPERATOR_TOKEN must either both be set or both be omitted.',
    );
  }

  return {
    dbPath,
    providerToken,
    providerId: envString(env, 'WORKER_GATEWAY_PROVIDER_ID', 'worker-gateway'),
    managementToken: envString(env, 'WORKER_GATEWAY_MANAGEMENT_TOKEN'),
    publicHost: envString(env, 'WORKER_GATEWAY_PUBLIC_HOST', '127.0.0.1'),
    publicPort: envPort(env, 'WORKER_GATEWAY_PUBLIC_PORT', 8780),
    providerHost: envString(env, 'WORKER_GATEWAY_PROVIDER_HOST', '127.0.0.1'),
    providerPort: envPort(env, 'WORKER_GATEWAY_PROVIDER_PORT', 8781),
    proxyHost: envString(env, 'WORKER_GATEWAY_PROXY_HOST', '127.0.0.1'),
    proxyPort: envPort(env, 'WORKER_GATEWAY_PROXY_PORT', 8782),
    proxyPublicOrigin: envString(env, 'WORKER_GATEWAY_PROXY_PUBLIC_ORIGIN'),
    allowAnonymousDevicePairing:
      envString(env, 'WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING') !== 'false',
    minProtocolVersion: envPositiveInt(
      env,
      'WORKER_GATEWAY_MIN_PROTOCOL_VERSION',
    ),
    minClientVersion: envString(env, 'WORKER_GATEWAY_MIN_CLIENT_VERSION'),
    maxPayloadBytes: envPositiveInt(env, 'WORKER_GATEWAY_MAX_PAYLOAD_BYTES'),
    ...(javaBaseUrl && javaOperatorToken
      ? {
          javaWorkspaceApi: {
            baseUrl: javaBaseUrl,
            operatorAuth: {
              token: javaOperatorToken,
              headerName: javaOperatorHeader,
            },
          },
        }
      : {}),
  };
}

async function main(): Promise<void> {
  const config = buildConfigFromEnv();
  const gateway = await createWorkerGateway(config);
  let shuttingDown = false;
  const shutdown = (signal?: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (signal) {
      process.stdout.write(
        `[worker-gateway] received ${signal}, shutting down...\n`,
      );
    }
    const forceExit = setTimeout(() => {
      process.exit(1);
    }, 5_000);
    forceExit.unref();
    void gateway.close().finally(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  if (process.connected === false) return shutdown();
  if (process.connected) process.once('disconnect', shutdown);
  process.stdout.write(
    `[worker-gateway] listening public=${gateway.publicUrl} provider=${gateway.providerUrl} proxy=${gateway.proxyOrigin}\n`,
  );
}

export function isDirectCliEntry(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== 'string' || argv1.length === 0) {
    return false;
  }
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === path.resolve(modulePath);
  }
}

if (isDirectCliEntry()) {
  void main().catch((error: unknown) => {
    process.stderr.write(
      `[worker-gateway] fatal: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
