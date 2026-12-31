/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { MID_TURN_QUEUE_DRAIN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { requestDaemon } from '../child-protocol.js';

export async function withTimeoutSignal<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([
    parentSignal,
    AbortSignal.timeout(timeoutMs),
  ]);

  const toAbortError = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error('Mid-turn message resolution aborted');

  if (signal.aborted) throw toAbortError();

  let rejectOnAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(toAbortError());
    signal.addEventListener('abort', rejectOnAbort, { once: true });
    if (signal.aborted) rejectOnAbort();
  });

  try {
    return await Promise.race([fn(signal), abortPromise]);
  } finally {
    if (rejectOnAbort) signal.removeEventListener('abort', rejectOnAbort);
  }
}

export async function waitForUserInput(
  client: AgentSideConnection,
  sessionId: string,
  promptId: string,
  signal: AbortSignal,
): Promise<boolean> {
  // Bound the RPC even if the bridge never receives the request.
  try {
    const result = await withTimeoutSignal(signal, 30_000, () =>
      requestDaemon(client, MID_TURN_QUEUE_DRAIN_METHOD, {
        sessionId,
        promptId,
        waitForUserInput: true,
      }),
    );
    return 'available' in result && result.available === true;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === 'TimeoutError') return false;
    throw error;
  }
}
