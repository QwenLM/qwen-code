/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { requestPermissionWithAbort } from './permissionUtils.js';

/**
 * Serializes permission prompts so a later prompt never overtakes an earlier
 * one, while an aborted caller still releases the queue.
 */
export class SessionPermissionQueue {
  #tail: Promise<void> = Promise.resolve();

  run(
    client: Pick<AgentSideConnection, 'requestPermission'>,
    params: RequestPermissionRequest,
    signal: AbortSignal,
    onSettled: () => void,
  ): Promise<RequestPermissionResponse> {
    const prior = this.#tail;
    const transportRequest = prior.then(() =>
      signal.aborted
        ? requestPermissionWithAbort(client, params, signal)
        : client.requestPermission(params),
    );
    // Advance the queue when the transport settles OR when the caller's
    // signal aborts — an orphaned RPC must not wedge later requests.
    let abortListener: (() => void) | undefined;
    const tail = Promise.race([
      transportRequest.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        abortListener = () => resolve();
        signal.addEventListener('abort', abortListener, { once: true });
      }),
    ]).finally(() => {
      onSettled();
      if (abortListener) signal.removeEventListener('abort', abortListener);
    });
    this.#tail = tail;
    return requestPermissionWithAbort(
      { requestPermission: () => transportRequest },
      params,
      signal,
    );
  }
}
