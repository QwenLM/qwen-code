/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildManagedLocalWorkerGatewaySpawnEnv,
  resolveManagedLocalWorkerGatewayConfig,
  type ManagedLocalWorkerGatewayInput,
} from './managed-local-worker-gateway.js';
import { buildManagedLocalWorkerGatewayChildEnv } from './support/commands/daemon-managed.js';

const options = {
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_DB_PATH: ':memory:',
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'off',
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_PROTOCOL_VERSION: '2',
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_CLIENT_VERSION: ' v1.2.3-beta+1 ',
  QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '131072',
};
const stale = {
  WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'true',
  WORKER_GATEWAY_MIN_PROTOCOL_VERSION: '1',
  WORKER_GATEWAY_MIN_CLIENT_VERSION: '0.1',
  WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '99999',
};

function spawnEnv(
  env: NodeJS.ProcessEnv,
  input: ManagedLocalWorkerGatewayInput = {},
) {
  const config = resolveManagedLocalWorkerGatewayConfig(input, env);
  if (config.mode !== 'spawn') throw new Error('Expected spawn');
  return buildManagedLocalWorkerGatewaySpawnEnv(config, stale);
}

describe('managed gateway spawn options', () => {
  it('passes managed settings through daemon launch without inheriting standalone settings', () => {
    expect(
      spawnEnv(buildManagedLocalWorkerGatewayChildEnv(options)),
    ).toMatchObject({
      WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'false',
      WORKER_GATEWAY_MIN_PROTOCOL_VERSION: '2',
      WORKER_GATEWAY_MIN_CLIENT_VERSION: 'v1.2.3-beta+1',
      WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '131072',
    });
    const defaults = spawnEnv(stale, {
      enabled: true,
      entryPath: process.execPath,
      dbPath: ':memory:',
    });
    for (const key of Object.keys(stale))
      expect(defaults).not.toHaveProperty(key);
  });

  it.each([
    ['http://remote.example', false],
    ['http://127.0.0.1:8780', true],
    ['https://remote.example', true],
  ] as const)('restricts management credentials for %s', (url, safe) => {
    const config = resolveManagedLocalWorkerGatewayConfig({
      url,
      managementToken: 'external-management',
      javaOperatorToken: 'private-broker',
      javaApiUrl: 'http://127.0.0.1:5011',
    });
    expect('managementToken' in config).toBe(safe);
    expect(config).not.toHaveProperty('javaOperatorToken');
    expect(config).not.toHaveProperty('javaApiUrl');
  });

  it('prefers explicit inputs, including false', () => {
    expect(
      spawnEnv(
        {
          ...options,
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'true',
        },
        {
          allowAnonymousDevicePairing: false,
          minProtocolVersion: 3,
          minClientVersion: '2.0',
          maxPayloadBytes: 65536,
        },
      ),
    ).toMatchObject({
      WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'false',
      WORKER_GATEWAY_MIN_PROTOCOL_VERSION: '3',
      WORKER_GATEWAY_MIN_CLIENT_VERSION: '2.0',
      WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '65536',
    });
  });

  it('accepts the largest payload limit representable by the worker websocket', () => {
    expect(
      spawnEnv({
        ...options,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '2147418111',
      }),
    ).toMatchObject({
      WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '2147418111',
    });
    expect(() =>
      buildManagedLocalWorkerGatewayChildEnv({
        ...options,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES: '2147418112',
      }),
    ).toThrow('QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MAX_PAYLOAD_BYTES');
  });

  it('includes the invalid raw value in validation errors', () => {
    expect(() =>
      buildManagedLocalWorkerGatewayChildEnv({
        ...options,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_PROTOCOL_VERSION: '0',
      }),
    ).toThrow(/MIN_PROTOCOL_VERSION: "0"/);
    expect(() =>
      buildManagedLocalWorkerGatewayChildEnv({
        ...options,
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MIN_CLIENT_VERSION: 'latest',
      }),
    ).toThrow(/MIN_CLIENT_VERSION: "latest"/);
  });

  it.each([
    ['ALLOW_ANONYMOUS_PAIRING', 'maybe'],
    ['MIN_PROTOCOL_VERSION', '0'],
    ['MIN_PROTOCOL_VERSION', '1.5'],
    ['MIN_PROTOCOL_VERSION', '1.0000000000000001'],
    ['MAX_PAYLOAD_BYTES', '131072.00000000001'],
    ['MIN_CLIENT_VERSION', 'latest'],
    ['MIN_CLIENT_VERSION', '9007199254740992.1'],
    ['MAX_PAYLOAD_BYTES', '9007199254740992'],
    ['MAX_PAYLOAD_BYTES', '2147418112'],
    ['MAX_PAYLOAD_BYTES', '-1'],
  ])('rejects invalid %s=%s only for spawn', (suffix, value) => {
    const key = `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_${suffix}`;
    const env = { ...options, [key]: value };
    expect(() => buildManagedLocalWorkerGatewayChildEnv(env)).toThrow(key);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ enabled: false }, env).mode,
    ).toBe('disabled');
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { url: 'https://gw.example.test' },
        env,
      ).mode,
    ).toBe('external');
  });
});
