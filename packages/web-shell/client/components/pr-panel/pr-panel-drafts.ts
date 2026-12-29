/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type {
  PrReactionGroup,
  PrReviewThreadComment,
  PrReviewThreadResolutionResult,
} from './pr-discussion-types';

export interface PrPostedComment {
  id: string;
  author: string;
  createdAt: string;
  body: string;
  url?: string;
}

export interface PrPanelPendingReplySuccess {
  threadId: string;
  comment: PrReviewThreadComment;
  postedAtSeq: number;
}

export interface PrPanelPendingCommentSuccess {
  comment: PrPostedComment;
  postedAtSeq: number;
}

export interface PrPanelPendingResolutionSuccess {
  thread: PrReviewThreadResolutionResult['thread'];
  updatedAtSeq: number;
}

export interface PrPanelDraftState {
  commentDraft: string;
  replyDrafts: Readonly<Record<string, string>>;
  openReplyThreads: readonly string[];
  /** Submitted comment body while its POST is in flight. */
  pendingComment?: string;
  /** Submitted reply bodies keyed by thread id while their POSTs are in flight. */
  pendingReplies?: Readonly<Record<string, string>>;
  /** Validation or network error for the bottom comment composer. */
  commentError?: string;
  /** Validation or network errors keyed by review thread id. */
  replyErrors?: Readonly<Record<string, string>>;
  /** Review thread ids with an in-flight resolve/unresolve request. */
  pendingResolutionThreads?: readonly string[];
  /** Errors keyed by review thread id for resolve/unresolve requests. */
  resolutionErrors?: Readonly<Record<string, string>>;
  /** Reaction subject ids with an in-flight request. */
  pendingReactionSubjects?: readonly string[];
  /** Errors keyed by reaction subject id. */
  reactionErrors?: Readonly<Record<string, string>>;
  /** Completed replies waiting for the currently mounted panel instance. */
  pendingReplySuccesses?: readonly PrPanelPendingReplySuccess[];
  /** Completed comments waiting for the currently mounted panel instance. */
  pendingCommentSuccesses?: readonly PrPanelPendingCommentSuccess[];
  /** Completed thread resolutions waiting for the mounted panel instance. */
  pendingResolutionSuccesses?: readonly PrPanelPendingResolutionSuccess[];
  /** Completed reactions waiting for the currently mounted panel instance. */
  pendingReactionSuccesses?: readonly {
    subjectId: string;
    reactionGroups: readonly PrReactionGroup[];
    updatedAtSeq: number;
  }[];
}

export const EMPTY_PR_PANEL_DRAFT_STATE: PrPanelDraftState = Object.freeze({
  commentDraft: '',
  replyDrafts: Object.freeze({}),
  openReplyThreads: Object.freeze([]),
  pendingReplies: Object.freeze({}),
});

export interface PrPanelDraftStore {
  get(key: string): PrPanelDraftState;
  update(
    key: string,
    updater: (current: PrPanelDraftState) => PrPanelDraftState,
  ): void;
  clear(key: string): void;
  subscribe(key: string, listener: () => void): () => void;
}

export function createPrPanelDraftStore(): PrPanelDraftStore {
  const entries = new Map<string, PrPanelDraftState>();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (key: string) => {
    const set = listeners.get(key);
    if (!set) return;
    for (const listener of [...set]) listener();
  };
  return {
    get: (key) => entries.get(key) ?? EMPTY_PR_PANEL_DRAFT_STATE,
    update: (key, updater) => {
      const current = entries.get(key) ?? EMPTY_PR_PANEL_DRAFT_STATE;
      const next = updater(current);
      if (next === current) return;
      entries.set(key, next);
      notify(key);
    },
    clear: (key) => {
      if (entries.delete(key)) notify(key);
    },
    subscribe: (key, listener) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(key);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(key);
      };
    },
  };
}

export const PrPanelDraftStoreContext = createContext<PrPanelDraftStore | null>(
  null,
);

export function usePrPanelDraftStore(): PrPanelDraftStore | null {
  return useContext(PrPanelDraftStoreContext);
}
