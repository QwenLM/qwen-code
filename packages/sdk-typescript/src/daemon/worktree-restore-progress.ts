/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  RestoreWorktreeSessionRequest,
  WorktreeRestoreProgress,
} from './restore-session-request.js';

export async function readWorktreeRestoreProgress(
  response: Response,
): Promise<WorktreeRestoreProgress | 'unsupported' | undefined> {
  if (response.status === 204) return;
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return response.status === 404 ? 'unsupported' : undefined;
  }
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('stage' in value)) return;
  const { stage } = value;
  const percent = 'percent' in value ? value.percent : undefined;
  switch (stage) {
    case 'extracting':
      if (percent === undefined) return { stage };
      if (
        typeof percent === 'number' &&
        Number.isInteger(percent) &&
        percent >= 0 &&
        percent <= 100
      ) {
        return { stage, percent };
      }
      return;
    case 'preparing':
    case 'checkout':
    case 'scanning':
    case 'links':
    case 'verifying':
    case 'loading':
      return percent === undefined ? { stage } : undefined;
    default:
      return;
  }
}

export function pollWorktreeRestoreProgress(
  { workspaceCwd: cwd, onProgress, signal }: RestoreWorktreeSessionRequest,
  createId: () => string,
  get: (
    query: URLSearchParams,
    signal: AbortSignal,
  ) => ReturnType<typeof readWorktreeRestoreProgress>,
) {
  if (!cwd || !onProgress || signal?.aborted) return;
  let operationId: string;
  try {
    operationId = createId();
  } catch {
    // Restore still works in environments without Web Crypto.
    return;
  }
  const query = new URLSearchParams({ cwd, operationId });
  const controller = new AbortController();
  const stop = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    controller.abort();
  };
  let showingStage = false;
  const poll = async () => {
    let progress: Awaited<ReturnType<typeof get>>;
    try {
      progress = await get(query, controller.signal);
    } catch {
      progress = undefined;
    }
    if (controller.signal.aborted) return;
    const sample = progress === 'unsupported' ? undefined : progress;
    if (sample || showingStage) {
      showingStage = Boolean(sample);
      try {
        await onProgress(sample ?? { stage: 'preparing' });
      } catch {
        // An observer failure must not affect the POST.
      }
    }
    if (progress === 'unsupported') return stop();
    if (!controller.signal.aborted) timer = setTimeout(poll, 500);
  };
  let timer = setTimeout(poll, 500);
  signal?.addEventListener('abort', stop, { once: true });
  return { operationId, stop };
}
