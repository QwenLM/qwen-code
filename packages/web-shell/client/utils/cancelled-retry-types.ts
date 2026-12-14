/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInputAnnotation,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { DaemonSessionOwnerSnapshot } from '../daemon/session/types';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';

export interface OptimisticUserMessage {
  sessionId: string;
  messageId: string;
  identity: TranscriptUserMessageIdentity;
  previousIdentity?: TranscriptUserMessageIdentity;
  owner: CancelledRetryOwner;
}

export interface FailedPrompt {
  sessionId: string;
  messageId: string;
  identity: TranscriptUserMessageIdentity;
  previousIdentity?: TranscriptUserMessageIdentity;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  inputAnnotations?: DaemonInputAnnotation[];
  idempotencyKey?: string;
  reason?: 'failed' | 'uncertain';
  owner: CancelledRetryOwner;
}

export interface TranscriptUserMessageIdentity {
  block: DaemonTranscriptBlock;
}

export interface InFlightPrompt {
  block: DaemonTranscriptBlock;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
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

export interface TranscriptTurnErrorIdentity {
  block: DaemonTranscriptBlock;
}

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
      inputAnnotations?: DaemonInputAnnotation[];
      idempotencyKey?: string;
      suppressInputHistory?: boolean;
      previousRetriedTurnErrorId: string | null;
      previousShowRetryHint: boolean;
    };

export type CancelledRetryRestoreResult = 'restored' | 'pending' | 'invalid';

export interface CancelledRetryOwner {
  sessionId?: string;
  workspaceCwd?: string;
  sessionKey?: string;
  sourceVersion: number;
  snapshot: DaemonSessionOwnerSnapshot;
}

export interface CancelledRetryEntry {
  owner?: CancelledRetryOwner;
  state: CancelledRetryState;
}
