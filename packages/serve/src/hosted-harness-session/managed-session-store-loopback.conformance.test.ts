/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseBridgeManagedSessionStore } from '@qwen-code/acp-bridge/bridgeTypes';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

const SESSION_KEY = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-1',
} as const;

const WRITER_ID = 'writer-1';
const WRITER_TOKEN = `qwt1_${'a'.repeat(43)}`;
const LEASE_DURATION_MS = 60_000;
const NOOP_FETCH: typeof fetch = async () => {
  throw new Error('conformance check should not perform network I/O');
};

function evaluateBridgeGate(
  baseUrl: string,
  allowInsecureHttp?: boolean,
):
  | { readonly accepted: true; readonly normalizedBaseUrl: string }
  | { readonly accepted: false } {
  try {
    const parsed = parseBridgeManagedSessionStore({
      baseUrl,
      tenantId: SESSION_KEY.tenantId,
      workspaceId: SESSION_KEY.workspaceId,
      writerId: WRITER_ID,
      leaseDurationMs: LEASE_DURATION_MS,
      ...(allowInsecureHttp === undefined ? {} : { allowInsecureHttp }),
    });
    return { accepted: true, normalizedBaseUrl: parsed.baseUrl };
  } catch (error) {
    if (
      error instanceof TypeError &&
      /must use HTTPS outside the loopback interface/.test(error.message)
    ) {
      return { accepted: false };
    }
    throw error;
  }
}

function evaluateCoreGate(
  baseUrl: string,
  allowInsecureHttp?: boolean,
): { readonly accepted: boolean } {
  try {
    createHttpManagedSessionStores({
      baseUrl,
      sessionKey: SESSION_KEY,
      writerId: WRITER_ID,
      writerToken: WRITER_TOKEN,
      leaseDurationMs: LEASE_DURATION_MS,
      fetchFn: NOOP_FETCH,
      ...(allowInsecureHttp === undefined ? {} : { allowInsecureHttp }),
    });
    return { accepted: true };
  } catch (error) {
    if (
      error instanceof ManagedSessionRecordError &&
      /plaintext HTTP on a non-loopback host/.test(error.message)
    ) {
      return { accepted: false };
    }
    throw error;
  }
}

// Covers every host spelling exercised by acp-bridge's bridgeTypes.test.ts and
// core's http-managed-session-store.test.ts, plus IPv4/IPv6/normalization and
// boundary cases where the two private loopback predicates could drift apart.
const CLEARTEXT_HOST_CORPUS: ReadonlyArray<{
  readonly baseUrl: string;
  readonly loopback: boolean;
}> = [
  // Accepted loopback spellings (IPv4, inet_aton normalization, localhost, IPv6)
  { baseUrl: 'http://127.0.0.0:8080', loopback: true },
  { baseUrl: 'http://127.0.0.1:8080', loopback: true },
  { baseUrl: 'http://127.0.0.1:8080/', loopback: true },
  { baseUrl: 'http://127.0.0.2:8080', loopback: true },
  { baseUrl: 'http://127.255.255.254:8080', loopback: true },
  { baseUrl: 'http://127.1', loopback: true },
  { baseUrl: 'http://127.1:8080', loopback: true },
  { baseUrl: 'http://0177.0.0.1:8080', loopback: true },
  { baseUrl: 'http://0x7f.1', loopback: true },
  { baseUrl: 'http://0x7f000001:8080', loopback: true },
  { baseUrl: 'http://2130706433:8080', loopback: true },
  { baseUrl: 'http://localhost:8080', loopback: true },
  { baseUrl: 'http://LOCALHOST:8080', loopback: true },
  { baseUrl: 'http://LocalHost:8080', loopback: true },
  { baseUrl: 'http://broker.localhost', loopback: true },
  { baseUrl: 'http://broker.localhost:8080', loopback: true },
  { baseUrl: 'http://Broker.LocalHost:8080', loopback: true },
  { baseUrl: 'http://a.b.localhost:8080', loopback: true },
  { baseUrl: 'http://.localhost:8080', loopback: true },
  { baseUrl: 'http://[::1]:8080', loopback: true },
  { baseUrl: 'http://[0:0:0:0:0:0:0:1]:8080', loopback: true },
  { baseUrl: 'http://[0000::0001]:8080', loopback: true },

  // Rejected non-loopback spellings (DNS, non-127 IPv4, non-::1 IPv6, traps)
  { baseUrl: 'http://session-store.test', loopback: false },
  { baseUrl: 'http://store.example.com', loopback: false },
  { baseUrl: 'http://10.0.0.1:8080', loopback: false },
  { baseUrl: 'http://169.254.0.1', loopback: false },
  { baseUrl: 'http://203.0.113.10:8080', loopback: false },
  { baseUrl: 'http://0.0.0.0:8080', loopback: false },
  { baseUrl: 'http://126.255.255.255:8080', loopback: false },
  { baseUrl: 'http://128.0.0.1:8080', loopback: false },
  { baseUrl: 'http://[fd00::1]:8080', loopback: false },
  { baseUrl: 'http://[::]:8080', loopback: false },
  { baseUrl: 'http://[::2]:8080', loopback: false },
  { baseUrl: 'http://[::ffff:127.0.0.1]:8080', loopback: false },
  { baseUrl: 'http://[::ffff:7f00:1]:8080', loopback: false },
  { baseUrl: 'http://127.example.com:8080', loopback: false },
  { baseUrl: 'http://127.foo.example.test', loopback: false },
  { baseUrl: 'http://127.0.0.a', loopback: false },
  { baseUrl: 'http://127.0.0.1.evil.test', loopback: false },
  { baseUrl: 'http://localhost.evil.test', loopback: false },
  { baseUrl: 'http://notlocalhost', loopback: false },
  { baseUrl: 'http://localhost.:8080', loopback: false },
];

describe('managed session-store loopback gate conformance', () => {
  it.each(CLEARTEXT_HOST_CORPUS)(
    'agrees across bridge parser and core store factory for $baseUrl (loopback=$loopback)',
    ({ baseUrl, loopback }) => {
      const bridge = evaluateBridgeGate(baseUrl);
      const core = evaluateCoreGate(baseUrl);

      expect(bridge.accepted).toBe(core.accepted);
      expect(bridge.accepted).toBe(loopback);

      if (bridge.accepted) {
        expect(evaluateCoreGate(bridge.normalizedBaseUrl).accepted).toBe(true);
      }
    },
  );

  it('honors allowInsecureHttp consistently across both gates for rejected cleartext hosts', () => {
    for (const { baseUrl } of CLEARTEXT_HOST_CORPUS.filter(
      (entry) => !entry.loopback,
    )) {
      expect(evaluateBridgeGate(baseUrl, false).accepted).toBe(false);
      expect(evaluateCoreGate(baseUrl, false).accepted).toBe(false);

      const bridgeOptIn = evaluateBridgeGate(baseUrl, true);
      expect(bridgeOptIn.accepted).toBe(true);
      expect(evaluateCoreGate(baseUrl, true).accepted).toBe(true);
      if (bridgeOptIn.accepted) {
        expect(
          evaluateCoreGate(bridgeOptIn.normalizedBaseUrl, true).accepted,
        ).toBe(true);
      }
    }
  });

  it.each([
    'https://broker.example.com',
    'https://session-store.test:8443',
    'https://[::ffff:127.0.0.1]:8443',
  ])('accepts HTTPS %s in both gates without allowInsecureHttp', (baseUrl) => {
    const bridge = evaluateBridgeGate(baseUrl);
    expect(bridge.accepted).toBe(true);
    expect(evaluateCoreGate(baseUrl).accepted).toBe(true);
    if (bridge.accepted) {
      expect(evaluateCoreGate(bridge.normalizedBaseUrl).accepted).toBe(true);
    }
  });
});
