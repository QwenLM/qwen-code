/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildManagedLocalWorkerGatewayJavaEnv,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  resolveManagedLocalWorkerGatewayConfig,
} from './managed-local-worker-gateway.js';

const VALID_PROVIDER_TOKEN = 'provider-token-valid-1234567890';

describe('managed-local worker-gateway config validation edge cases', () => {
  it('accepts HTTP default port 80 for spawn origins and normalizes wildcard hosts to loopback origins', () => {
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: process.execPath,
      publicHost: '0.0.0.0',
      publicPort: 80,
      providerHost: '::',
      providerPort: 81,
      proxyHost: '::',
      proxyPort: 82,
      providerToken: VALID_PROVIDER_TOKEN,
      managementToken: VALID_PROVIDER_TOKEN,
    });
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.publicHost).toBe('0.0.0.0');
    expect(config.providerHost).toBe('::');
    expect(config.proxyHost).toBe('::');
    expect(config.publicUrl).toBe('http://127.0.0.1');
    expect(config.providerUrl).toBe('http://127.0.0.1:81');
    expect(config.proxyOrigin).toBe('http://127.0.0.1:82');
    expect(
      buildManagedLocalWorkerGatewayJavaEnv({
        enabled: true,
        publicUrl: config.publicUrl,
        providerUrl: config.providerUrl,
        proxyOrigin: config.proxyOrigin,
        config,
      }),
    ).toMatchObject({
      QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL: 'http://127.0.0.1',
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL: 'http://127.0.0.1:81',
      QWEN_MANAGED_WORKER_GATEWAY_PROXY_ORIGIN: 'http://127.0.0.1:82',
    });
  });

  it('rejects custom healthPath in spawn mode because the child only serves /healthz', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        healthPath: '/readyz',
      }),
    ).toThrow(/only supports healthPath "\/healthz"/);
    expect(
      resolveManagedLocalWorkerGatewayConfig({
        url: 'https://gateway.example.test',
        healthPath: '/readyz',
      }),
    ).toMatchObject({ mode: 'external', healthPath: '/readyz' });
  });

  it('honors explicit enabled flags without parsing the env boolean', () => {
    const env = {
      [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'maybe',
    };
    expect(
      resolveManagedLocalWorkerGatewayConfig({ enabled: false }, env),
    ).toEqual({ mode: 'disabled', enabled: false });
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { enabled: true, entryPath: process.execPath },
        env,
      ).mode,
    ).toBe('spawn');
  });
});
