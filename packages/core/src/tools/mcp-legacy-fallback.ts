/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type Client,
  type ConnectOptions,
  type Transport,
} from '@modelcontextprotocol/client';

/**
 * Connects `client` over `transport`. The SDK falls back to the 2025
 * `initialize` handshake by itself only when a Streamable HTTP server answers
 * the version probe with an error. When the probe times out, gets a 5xx or an
 * unusable reply, or loses its connection, this closes the transport and
 * connects again, without a probe, over the one `freshTransport` returns.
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
    await client.connect(await freshTransport(error), {
      ...options,
      prior: { kind: 'legacy' },
    });
  }
}

function isProbeFailure(error: unknown): boolean {
  if (!(error instanceof SdkError)) return false;
  if (error.code === SdkErrorCode.EraNegotiationFailed) return true;
  // The code covers every request timeout. A slow `initialize` after the SDK
  // chose the 2025 handshake itself must not run twice.
  return (
    error.code === SdkErrorCode.RequestTimeout &&
    error.message.startsWith('Version negotiation probe')
  );
}
