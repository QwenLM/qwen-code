import {
  DaemonHttpError,
  DaemonPendingPromptLimitError,
  type DaemonInputAnnotation,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

export function resolvePreparedSubmit(
  prompt: string,
  inputAnnotations: readonly DaemonInputAnnotation[],
  prepared: void | {
    prompt: string;
    inputAnnotations?: readonly DaemonInputAnnotation[];
  },
) {
  if (!prepared || typeof prepared.prompt !== 'string') {
    return { prompt, inputAnnotations };
  }
  return {
    prompt: prepared.prompt,
    inputAnnotations: prepared.inputAnnotations ?? inputAnnotations,
  };
}

export class PromptDispatchCancelledError extends Error {
  override name = 'AbortError';
}

const DEFINITE_REJECTION_HTTP_STATUSES = new Set([
  400, 401, 403, 404, 409, 413, 429, 501,
]);

export function isDefinitelyRejectedPromptAdmission(error: unknown): boolean {
  const rpcRejected =
    typeof error === 'object' &&
    error !== null &&
    'rpcRejected' in error &&
    (error as { rpcRejected?: unknown }).rpcRejected === true;
  return (
    rpcRejected ||
    error instanceof PromptDispatchCancelledError ||
    error instanceof DaemonPendingPromptLimitError ||
    (error instanceof DaemonHttpError &&
      DEFINITE_REJECTION_HTTP_STATUSES.has(error.status))
  );
}

export function isMcpAppPromptAdmissionRejected(error: unknown): boolean {
  return isDefinitelyRejectedPromptAdmission(error);
}

export function createPromptIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `prompt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getRetryableTurnError(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.kind === 'user') {
      if (block.meta?.['source'] === 'background_notification') continue;
      break;
    }
    if (block?.kind === 'error' && block.source === 'turn_error') {
      return block;
    }
    if (
      block?.kind === 'status' &&
      (block.source === 'model_switch_summary' ||
        (block.source === undefined &&
          block.text.startsWith('Model switched: ')))
    )
      continue;
    if (block?.kind !== 'debug') break;
  }
  return undefined;
}
