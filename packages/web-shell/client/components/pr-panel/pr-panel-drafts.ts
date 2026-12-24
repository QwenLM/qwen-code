/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';

export interface PrPanelDraftState {
  commentDraft: string;
  replyDrafts: Record<string, string>;
  openReplyThreads: string[];
}

export interface PrPanelDraftStore {
  get(key: string): PrPanelDraftState | undefined;
  set(key: string, state: PrPanelDraftState): void;
  clear(key: string): void;
}

export function createPrPanelDraftStore(): PrPanelDraftStore {
  const entries = new Map<string, PrPanelDraftState>();
  return {
    get: (key) => entries.get(key),
    set: (key, state) => {
      entries.set(key, state);
    },
    clear: (key) => {
      entries.delete(key);
    },
  };
}

export const PrPanelDraftStoreContext = createContext<PrPanelDraftStore | null>(
  null,
);

export function usePrPanelDraftStore(): PrPanelDraftStore | null {
  return useContext(PrPanelDraftStoreContext);
}
