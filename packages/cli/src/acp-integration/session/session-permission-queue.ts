/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { PermissionCancelled } from '@qwen-code/acp-protocol/child/families/mode-model.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { createElicitationWithAbort } from './ask-user-elicitation.js';
import { requestPermissionWithAbort } from './permissionUtils.js';

/**
 * Serializes interactive prompts (permissions and form elicitations) so a later
 * prompt never overtakes an earlier one, while an aborted caller still releases
 * the queue.
 */
export class SessionPermissionQueue {
  #tail: Promise<void> = Promise.resolve();
  #pendingCount = 0;

  hasPending(): boolean {
    return this.#pendingCount > 0;
  }

  #enqueue<T>(
    start: () => Promise<T>,
    runWithAbort: (
      deferred: () => Promise<T>,
      signal: AbortSignal,
    ) => Promise<T>,
    signal: AbortSignal,
    onSettled: () => void,
  ): Promise<T> {
    this.#pendingCount += 1;
    let decremented = false;
    const decrementPending = (): void => {
      if (decremented) return;
      decremented = true;
      this.#pendingCount = Math.max(0, this.#pendingCount - 1);
    };
    const prior = this.#tail;
    const transportRequest = prior.then(() =>
      signal.aborted ? runWithAbort(start, signal) : start(),
    );
    const transportSettled = transportRequest.then(
      () => undefined,
      () => undefined,
    );
    let abortListener: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      abortListener = () => resolve();
      signal.addEventListener('abort', abortListener, { once: true });
    });
    // Release the caller when its transport settles OR when its signal aborts —
    // an orphaned RPC must not wedge later requests.
    const released = Promise.race([transportSettled, aborted]).finally(() => {
      decrementPending();
      onSettled();
      if (abortListener) signal.removeEventListener('abort', abortListener);
    });
    // The queue, unlike the caller, only honours an abort once the predecessor
    // has finished; otherwise a request queued behind an active prompt would
    // let the next one overlap that prompt. Either way a successor starts only
    // after this release is booked, so a prompt answered by a closing session
    // aborts its queued successors instead of starting them.
    this.#tail = Promise.race([
      transportSettled,
      prior.then(() => aborted),
    ]).then(() => released);
    return runWithAbort(() => transportRequest, signal).finally(
      decrementPending,
    );
  }

  run(
    client: Pick<AgentSideConnection, 'requestPermission'> &
      Partial<Pick<AgentSideConnection, 'extNotification'>>,
    params: RequestPermissionRequest,
    signal: AbortSignal,
    onSettled: () => void,
  ): Promise<RequestPermissionResponse> {
    const childRequestId = params._meta?.[META_KEYS.childPermissionRequestId];
    return this.#enqueue(
      () => {
        const request = client.requestPermission(params);
        if (typeof childRequestId !== 'string') return request;

        const cancelRequest = () => {
          void client
            .extNotification?.(CHILD_NOTIFICATIONS.permissionCancelled, {
              sessionId: params.sessionId,
              childRequestId,
            } satisfies PermissionCancelled)
            .catch(() => {});
        };
        if (signal.aborted) cancelRequest();
        else signal.addEventListener('abort', cancelRequest, { once: true });
        return request.finally(() => {
          signal.removeEventListener('abort', cancelRequest);
        });
      },
      (deferred, abortSignal) =>
        requestPermissionWithAbort(
          { requestPermission: deferred },
          params,
          abortSignal,
        ),
      signal,
      onSettled,
    );
  }

  runElicitation(
    client: Partial<Pick<AgentSideConnection, 'unstable_createElicitation'>>,
    params: CreateElicitationRequest,
    signal: AbortSignal,
    onSettled: () => void,
  ): Promise<CreateElicitationResponse> {
    return this.#enqueue(
      () => {
        if (typeof client.unstable_createElicitation !== 'function') {
          return Promise.reject(
            new Error(
              'ACP client does not implement unstable_createElicitation.',
            ),
          );
        }
        return client.unstable_createElicitation(params);
      },
      (deferred, abortSignal) =>
        createElicitationWithAbort(
          { unstable_createElicitation: deferred },
          params,
          abortSignal,
        ),
      signal,
      onSettled,
    );
  }
}
