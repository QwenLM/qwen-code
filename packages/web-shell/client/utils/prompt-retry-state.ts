/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInputAnnotation,
  DaemonTranscriptBlock,
  PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  DaemonSessionOwnerSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';

export interface TranscriptUserMessageIdentity {
  block: DaemonTranscriptBlock;
}

export interface TranscriptTurnErrorIdentity {
  block: DaemonTranscriptBlock;
}

export interface CancelledRetryOwner {
  sessionId?: string;
  workspaceCwd?: string;
  sessionKey?: string;
  sourceVersion: number;
  snapshot: DaemonSessionOwnerSnapshot;
}

export interface FailedPrompt {
  sessionId: string;
  messageId: string;
  identity: TranscriptUserMessageIdentity;
  previousIdentity?: TranscriptUserMessageIdentity;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  extraBlocks?: PromptContentBlock[];
  inputAnnotations?: DaemonInputAnnotation[];
  idempotencyKey?: string;
  reason?: 'failed' | 'uncertain';
  owner: CancelledRetryOwner;
}

export interface InFlightPrompt {
  block: DaemonTranscriptBlock;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  extraBlocks?: PromptContentBlock[];
  inputAnnotations?: DaemonInputAnnotation[];
  /** The daemon's id for the prompt, known once it is admitted. */
  promptId?: string;
}

/**
 * A prompt this tab cancelled and may take back once the daemon reports the
 * turn as ended. Nothing is decided before that: output the turn produced
 * before the cancel landed can still be on its way when the cancel returns.
 * The turn is recognised by the prompt's id, or — when the cancel cut the
 * admission response short — as the next turn of this client's to settle.
 */
export interface CancelledPromptTakeBack {
  prompt: InFlightPrompt;
  promptId: string | undefined;
  clientId: string | undefined;
  sessionId: string | undefined;
  owner: DaemonSessionOwnerSnapshot;
  historyComplete: boolean;
  requestedAt: number;
}

export function settlesCancelledPrompt(
  event: { promptId: string; originatorClientId?: string },
  takeBack: CancelledPromptTakeBack,
): boolean {
  if (takeBack.promptId !== undefined) {
    return event.promptId === takeBack.promptId;
  }
  return (
    takeBack.clientId !== undefined &&
    event.originatorClientId === takeBack.clientId
  );
}

/** Longest a cancelled turn may take to settle before its take-back lapses. */
export const CANCELLED_TURN_SETTLE_TIMEOUT_MS = 10_000;

export interface FailedPromptRetry {
  sessionId: string;
  messageId: string;
  startedAt: number;
  admitted: boolean;
  settled: boolean;
  owner: CancelledRetryOwner;
  transcriptIdentity:
    | { kind: 'failed-prompt'; identity: TranscriptUserMessageIdentity }
    | { kind: 'turn-error'; identity: TranscriptTurnErrorIdentity };
}

export type CancelledRetryState =
  | {
      kind: 'failed-prompt';
      attemptId: number;
      failed: FailedPrompt;
    }
  | {
      kind: 'turn-error';
      attemptId: number;
      errorId: string;
      identity: TranscriptTurnErrorIdentity;
      text: string;
      images?: PromptImage[];
      files?: PromptFile[];
      extraBlocks?: PromptContentBlock[];
      inputAnnotations?: DaemonInputAnnotation[];
      idempotencyKey?: string;
      suppressInputHistory?: boolean;
      previousRetriedTurnErrorId: string | null;
      previousShowRetryHint: boolean;
    };

export type CancelledRetryRestoreResult = 'restored' | 'pending' | 'invalid';

export function resolveComposerScopeKey(
  composerScopeKey: string | undefined,
  sessionContext: DaemonProductSessionContext | undefined,
): string | undefined {
  const trimmed = composerScopeKey?.trim();
  if (trimmed) return trimmed;
  if (sessionContext?.kind === 'standalone') return 'standalone';
  if (sessionContext?.kind === 'live') return 'live';
  return undefined;
}
