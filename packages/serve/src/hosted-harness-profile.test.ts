/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HOSTED_HARNESS_DRAIN_TIMEOUT_MS,
  DEFAULT_HOSTED_HARNESS_MAX_IMPORTS,
  hostedHarnessDrainTimeoutMs,
  hostedHarnessMaxImports,
  hostedHarnessMaxSessions,
  hostedHarnessMaxTurns,
  hostedRecoveryImages,
  isHostedHarnessPullMode,
  validateHostedHarnessProfile,
} from './hosted-harness-profile.js';

const options = {
  port: 0,
  hostname: '127.0.0.1',
  mode: 'http-bridge' as const,
};

describe('Hosted Harness profile', () => {
  it('leaves the ordinary daemon available', () => {
    expect(() => validateHostedHarnessProfile(options)).not.toThrow();
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        experimentalPairedEngines: true,
      }),
    ).not.toThrow();
  });

  it('accepts loopback no-tool deployment credentials', () => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        profile: 'hosted-harness',
        token: 'harness-secret',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      }),
    ).not.toThrow();
  });

  it('accepts the Hosted Broker credential pair', () => {
    const privateOptions = {
      ...options,
      profile: 'hosted-harness' as const,
      token: 'harness-secret',
      serveWebShell: false,
      hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      managedRuntimeBrokerUrl: 'http://127.0.0.1:8080',
      managedRuntimeBrokerToken: 'broker-secret',
    };
    expect(() => validateHostedHarnessProfile(privateOptions)).not.toThrow();
  });

  it('requires explicit opt-in for an HTTP Broker over a private network', () => {
    const optionsForPrivateNetwork = {
      ...options,
      profile: 'hosted-harness' as const,
      hostname: '127.0.0.1',
      token: 'harness-secret',
      serveWebShell: false,
      hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      managedRuntimeBrokerUrl: 'http://runtime-broker:4182',
      managedRuntimeBrokerToken: 'broker-secret',
    };

    expect(() =>
      validateHostedHarnessProfile({
        ...optionsForPrivateNetwork,
        managedRuntimeBrokerRequireTls: true,
      }),
    ).toThrow('must use HTTPS');
    expect(() =>
      validateHostedHarnessProfile({
        ...optionsForPrivateNetwork,
        managedRuntimeBrokerRequireTls: false,
      }),
    ).not.toThrow();
  });

  it.each([
    { hostname: '0.0.0.0', error: 'loopback' },
    { mode: 'native' as const, error: '--http-bridge' },
    { token: '', error: 'bearer token' },
    { serveWebShell: true, error: '--no-web' },
    { enableSessionShell: true, error: 'WebSocket tunnels' },
    { clientMcpOverWs: true, error: 'WebSocket tunnels' },
    { cdpTunnelOverWs: true, error: 'WebSocket tunnels' },
    { allowOrigins: ['https://example.com'], error: 'browser origins' },
    {
      experimentalPairedEngines: true,
      error: 'does not pair execution engines',
    },
    { standbyOnly: true, error: 'standby mode options' },
    { standbyPoolSize: 1, error: 'standby mode options' },
    { standbyReplenish: 'idle' as const, error: 'standby mode options' },
    {
      managedRuntimeBrokerUrl: 'http://127.0.0.1:8080',
      error: 'both URL and token',
    },
    { hostedHarnessCapabilityDigest: 'invalid', error: 'sha256' },
  ])('rejects invalid hosted configuration: %j', ({ error, ...option }) => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        profile: 'hosted-harness',
        token: 'harness-secret',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
        ...option,
      }),
    ).toThrow(error);
  });

  it.each([
    { experimentalManagedAgents: true },
    { experimentalManagedRuntimeWorker: true },
    { experimentalManagedRuntimeAutoLocal: true },
    { experimentalManagedRuntimeUrl: 'http://127.0.0.1:8080' },
    { experimentalManagedRuntimeToken: '' },
  ])('rejects an unsupported experimental option: %j', (option) => {
    expect(() =>
      validateHostedHarnessProfile({ ...options, ...option }),
    ).toThrow('not implemented');
  });

  describe('work pull', () => {
    const hosted = {
      ...options,
      profile: 'hosted-harness' as const,
      token: 'harness-secret',
      serveWebShell: false,
      hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
    };
    beforeEach(() =>
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', undefined),
    );
    afterEach(() => vi.unstubAllEnvs());

    it('accepts a pool member with a work URL without binding a loopback hostname', () => {
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_URL', 'http://127.0.0.1:8081');
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'pod-a');
      expect(isHostedHarnessPullMode(hosted)).toBe(true);
      expect(() =>
        validateHostedHarnessProfile({ ...hosted, hostname: '0.0.0.0' }),
      ).not.toThrow();
    });

    it('validates QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', () => {
      expect(hostedHarnessDrainTimeoutMs()).toBe(
        DEFAULT_HOSTED_HARNESS_DRAIN_TIMEOUT_MS,
      );
      vi.stubEnv('QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', '30000');
      expect(hostedHarnessDrainTimeoutMs()).toBe(30_000);
      vi.stubEnv('QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', '0');
      expect(() => validateHostedHarnessProfile(hosted)).toThrow(
        'QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS must be a positive integer',
      );
    });

    it('accepts a remote HTTP work URL only with the explicit opt-in', () => {
      vi.stubEnv(
        'QWEN_MANAGED_HARNESS_WORK_URL',
        'http://managed-agent.internal:19099',
      );
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'pod-a');
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', 'TRUE');
      expect(() => validateHostedHarnessProfile(hosted)).toThrow(
        'HTTPS outside the loopback interface',
      );

      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', 'true');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
    });

    it.each([
      {
        url: 'http://127.0.0.1:8081',
        error: 'requires QWEN_HOSTED_HARNESS_INSTANCE_ID',
      },
      {
        url: 'http://managed-agent.internal',
        instanceId: 'pod-a',
        error: 'HTTPS outside the loopback interface',
      },
      {
        url: 'http://127.0.0.1:8081',
        instanceId: 'pod-a',
        tlsCert: 'cert.pem',
        error: 'does not support TLS',
      },
    ])('rejects $error', ({ url, instanceId, tlsCert, error }) => {
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_URL', url);
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', instanceId);
      expect(() =>
        validateHostedHarnessProfile({ ...hosted, tlsCert }),
      ).toThrow(error);
    });

    it('accepts a positive resident Session limit', () => {
      vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_SESSIONS', '200');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
      expect(hostedHarnessMaxSessions()).toBe(200);
    });

    it.each(['', '0', '-1', '1.5', '01', 'ten', '1000000000'])(
      'rejects the resident Session limit %j',
      (value) => {
        vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_SESSIONS', value);
        expect(() => validateHostedHarnessProfile(hosted)).toThrow(
          'QWEN_HOSTED_HARNESS_MAX_SESSIONS must be a positive integer',
        );
      },
    );

    it('reads an optional positive Turn limit', () => {
      expect(hostedHarnessMaxTurns()).toBeUndefined();
      vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_TURNS', '450');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
      expect(hostedHarnessMaxTurns()).toBe(450);
    });

    it.each(['', '0', '-1', '1.5', 'ten'])(
      'rejects the Turn limit %j',
      (value) => {
        vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_TURNS', value);
        expect(() => validateHostedHarnessProfile(hosted)).toThrow(
          'QWEN_HOSTED_HARNESS_MAX_TURNS must be a positive integer',
        );
      },
    );

    it('defaults and validates QWEN_HOSTED_HARNESS_MAX_IMPORTS', () => {
      expect(hostedHarnessMaxImports()).toBe(
        DEFAULT_HOSTED_HARNESS_MAX_IMPORTS,
      );
      vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_IMPORTS', '4');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
      expect(hostedHarnessMaxImports()).toBe(4);
      vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_IMPORTS', '0');
      expect(() => validateHostedHarnessProfile(hosted)).toThrow(
        'QWEN_HOSTED_HARNESS_MAX_IMPORTS must be a positive integer',
      );
    });

    it('reads the recovery image mode and refuses an unknown one', () => {
      expect(hostedRecoveryImages()).toBeUndefined();
      vi.stubEnv('QWEN_HOSTED_RECOVERY_IMAGE', 'shadow');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
      expect(hostedRecoveryImages()).toBe('shadow');
      vi.stubEnv('QWEN_HOSTED_RECOVERY_IMAGE', 'on');
      expect(() => validateHostedHarnessProfile(hosted)).toThrow(
        'QWEN_HOSTED_RECOVERY_IMAGE must be publish, shadow or read.',
      );
    });
  });

  it.each([
    { managedRuntimeBrokerToken: 'secret' },
    { managedRuntimeBrokerRequireTls: false },
  ])('rejects hosted options outside hosted mode: %j', (option) => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        ...option,
      }),
    ).toThrow('require --profile hosted-harness');
  });
});
