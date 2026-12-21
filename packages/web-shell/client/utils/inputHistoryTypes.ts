/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Declaration-safe mirrors of the input-history types from `@qwen-code/qwen-code-core`.
 *
 * `@qwen-code/qwen-code-core` is a private workspace package (not a runtime or peer
 * dependency of `@qwen-code/web-shell`). Runtime helpers are bundled into `dist/*.js`
 * by Vite, while keeping type signatures local prevents `tsc` from emitting repo-only
 * specifiers into `dist/types/**` (enforced by `scripts/verify-publish-artifacts.mjs`).
 */

export interface InputHistoryItem {
  text: string;
  count: number;
  lastUsedAt: number;
  pinned?: boolean;
  pinnedAt?: number;
}

export type InputHistoryMatchSection =
  | 'pinned'
  | 'frequent'
  | 'recent'
  | 'search';

export interface RankedInputHistoryMatch {
  item: InputHistoryItem;
  section: InputHistoryMatchSection;
}

export interface RankInputHistoryOptions {
  hideBareSlash?: boolean;
  now?: number;
}
