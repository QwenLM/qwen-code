/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wire-format mirror of `BridgePendingInteraction*` in
 * `packages/acp-bridge/src/bridgeTypes.ts`; keep fields synchronized.
 * Session runtime interaction details returned by live session endpoints.
 */
export interface DaemonPendingInteractionOption {
  optionId: string;
  label?: string;
  kind?: string;
}

export interface DaemonPendingPermissionInteraction {
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: DaemonPendingInteractionOption[];
}

export interface DaemonPendingUserQuestion {
  /** Key to use in `PermissionResponse.answers` when voting. */
  answerKey: string;
  header?: string;
  question?: string;
  options?: Array<{
    label?: string;
    description?: string;
    recommended?: boolean;
  }>;
  multiSelect?: boolean;
  [key: string]: unknown;
}

export interface DaemonPendingUserQuestionInteraction {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: DaemonPendingUserQuestion[];
  options: DaemonPendingInteractionOption[];
}

export type DaemonPendingInteraction =
  | DaemonPendingPermissionInteraction
  | DaemonPendingUserQuestionInteraction;
