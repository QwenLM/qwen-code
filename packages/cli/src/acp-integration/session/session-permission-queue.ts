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
import { requestQuestionChoices } from './question-choices.js';
import { requestPermissionWithAbort } from './permissionUtils.js';

/**
 * Serializes permission prompts so a later prompt never overtakes an earlier
 * one, while an aborted caller still releases the queue.
 */
export class SessionPermissionQueue {
  #tail: Promise<void> = Promise.resolve();
  #pendingCount = 0;

  constructor(private readonly structuredQuestions = false) {}

  hasPending(): boolean {
    return this.#pendingCount > 0;
  }

  run(
    client: Pick<AgentSideConnection, 'requestPermission'>,
    params: RequestPermissionRequest,
    signal: AbortSignal,
    onSettled: () => void,
  ): Promise<RequestPermissionResponse> {
    this.#pendingCount += 1;
    let decremented = false;
    const decrementPending = (): void => {
      if (decremented) return;
      decremented = true;
      this.#pendingCount = Math.max(0, this.#pendingCount - 1);
    };
    const prior = this.#tail;
    const transportRequest = prior.then(() => {
      if (signal.aborted)
        return requestPermissionWithAbort(client, params, signal);
      const meta = params.toolCall._meta;
      if (
        !this.structuredQuestions &&
        meta?.['qwenInteractionKind'] === 'user_question'
      ) {
        const questions = meta['qwenQuestions'];
        if (!Array.isArray(questions)) throw new Error('Missing questions.');
        return requestQuestionChoices(client, params, questions, signal);
      }
      return client.requestPermission(params);
    });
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
      decrementPending();
      onSettled();
      if (abortListener) signal.removeEventListener('abort', abortListener);
    });
    this.#tail = tail;
    return requestPermissionWithAbort(
      { requestPermission: () => transportRequest },
      params,
      signal,
    ).finally(decrementPending);
  }
}
