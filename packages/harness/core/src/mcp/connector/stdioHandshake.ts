/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Transport } from '@modelcontextprotocol/client';

export class StdioProbeTimeoutError extends Error {
  constructor() {
    super('server/discover timed out before legacy initialization');
    this.name = 'StdioProbeTimeoutError';
  }
}

/**
 * SDK 2.2 chooses the legacy handshake internally when its stdio probe times
 * out. Intercept that initialize before writing to the probed process. A
 * matching JSON-RPC reply (including Method not found) permits in-place fallback.
 */
export function guardStdioProbeFallback(transport: Transport): () => void {
  const send = transport.send;
  let pendingProbeId: string | number | undefined;
  let restoreReceiver: (() => void) | undefined;

  transport.send = (message, ...rest) => {
    if ('method' in message && 'id' in message) {
      if (message.method === 'server/discover') {
        // At send time the SDK's probe window owns the incoming handler.
        restoreReceiver?.();
        pendingProbeId = message.id;
        const receive = transport.onmessage;
        const observe: NonNullable<Transport['onmessage']> = (
          reply,
          ...extra
        ) => {
          if (
            !('method' in reply) &&
            'id' in reply &&
            reply.id === pendingProbeId
          ) {
            pendingProbeId = undefined;
          }
          receive?.call(transport, reply, ...extra);
        };
        transport.onmessage = observe;
        restoreReceiver = () => {
          if (transport.onmessage === observe) transport.onmessage = receive;
        };
      } else if (
        message.method === 'initialize' &&
        pendingProbeId !== undefined
      ) {
        return Promise.reject(new StdioProbeTimeoutError());
      }
    }
    return send.call(transport, message, ...rest);
  };

  return () => {
    transport.send = send;
    restoreReceiver?.();
  };
}
