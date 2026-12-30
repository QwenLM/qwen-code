/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type RemoteConnectionFailure =
  | 'origin-denied'
  | 'cross-origin-blocked'
  | 'network-or-cert'
  | 'allowed-probe-failed';

const STEP_TIMEOUT_MS = 5_000;

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error('Connection diagnosis was aborted.');
  error.name = 'AbortError';
  return error;
}

function createStepSignal(abortSignal?: AbortSignal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STEP_TIMEOUT_MS);
  const onAbort = () => controller.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout);
      abortSignal?.removeEventListener('abort', onAbort);
    },
  };
}

export function isCorsOriginDenied(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === 'cors_origin_denied'
  );
}

export async function diagnoseRemoteConnection(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<RemoteConnectionFailure> {
  if (signal?.aborted) throw abortError(signal.reason);
  const probeUrl = `${baseUrl}/capabilities`;

  const simple = createStepSignal(signal);
  try {
    let response: Response | undefined;
    try {
      response = await fetch(probeUrl, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        signal: simple.signal,
      });
    } catch {
      response = undefined;
    }
    if (signal?.aborted) throw abortError(signal.reason);
    if (simple.signal.aborted) return 'network-or-cert';
    if (response) {
      if (response.status === 403) {
        const body: unknown = await response.json().catch(() => undefined);
        if (signal?.aborted) throw abortError(signal.reason);
        if (simple.signal.aborted) return 'network-or-cert';
        if (isCorsOriginDenied(body)) return 'origin-denied';
      }
      return 'allowed-probe-failed';
    }
  } finally {
    simple.cleanup();
  }

  const opaque = createStepSignal(signal);
  try {
    await fetch(probeUrl, {
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      signal: opaque.signal,
    });
    if (signal?.aborted) throw abortError(signal.reason);
    return 'cross-origin-blocked';
  } catch {
    if (signal?.aborted) throw abortError(signal.reason);
    return 'network-or-cert';
  } finally {
    opaque.cleanup();
  }
}
