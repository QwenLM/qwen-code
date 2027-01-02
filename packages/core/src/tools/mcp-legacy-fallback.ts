/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  SUPPORTED_PROTOCOL_VERSIONS,
  UnsupportedProtocolVersionError,
  type Client,
  type ConnectOptions,
  type Transport,
} from '@modelcontextprotocol/client';
import { McpOAuthRefreshUnavailableError } from '../mcp/silent-oauth-client-provider.js';

/**
 * Retries a failed Streamable HTTP probe on a fresh transport with a single
 * legacy handshake when the SDK did not already fall back.
 * `freshTransport` throws the error it is given when the caller no longer
 * wants the connection.
 */
export async function connectWithLegacyFallback(
  client: Client,
  transport: Transport,
  options: ConnectOptions,
  freshTransport: (probeError: unknown) => Promise<Transport>,
): Promise<void> {
  try {
    await client.connect(transport, options);
  } catch (error) {
    if (
      !(transport instanceof StreamableHTTPClientTransport) ||
      !isProbeFailure(error)
    ) {
      throw error;
    }
    // The SDK has already detached the failed transport from the client.
    await transport.close().catch(() => {});
    // The SDK wraps errors thrown by fetch during the probe.
    if (
      error instanceof SdkError &&
      error.cause instanceof McpOAuthRefreshUnavailableError
    ) {
      throw error.cause;
    }
    await client.connect(await freshTransport(error), {
      ...options,
      prior: { kind: 'legacy' },
    });
  }
}

function isProbeFailure(error: unknown): boolean {
  if (error instanceof UnsupportedProtocolVersionError) {
    // The SDK can reject a mixed list because its modern versions do not
    // overlap. Never retry a rejection of the legacy initialize itself.
    return (
      error.requested === '2026-07-28' &&
      SUPPORTED_PROTOCOL_VERSIONS.some((version) =>
        error.supported.includes(version),
      )
    );
  }
  if (!(error instanceof SdkError)) return false;
  if (error.code === SdkErrorCode.EraNegotiationFailed) return true;
  // The code covers every request timeout. A slow `initialize` after the SDK
  // chose the 2025 handshake itself must not run twice.
  return (
    error.code === SdkErrorCode.RequestTimeout &&
    error.message.startsWith('Version negotiation probe')
  );
}
