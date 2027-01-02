/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  GENERATED_UI_STATE_GET_METHOD,
  GENERATED_UI_STATE_SET_METHOD,
  MOD_LOG_NOTIFICATION,
  SERVE_CONTROL_EXT_METHODS,
} from '../methods.js';

/** What the daemon asks of the child, about a live session. */
export interface UiRequests extends GeneratedUiStateRequests {
  /**
   * What the session's Mods make of a row of the transcript, at one of the
   * sites that the handshake names with `MOD_ROWS_CLIENT_CAPABILITY`. Invalid
   * params have a `data.errorKind` of `invalid_mod_row`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionModRow]: {
    params: SessionModRowParams;
    result: BridgeModRowAnswer;
  };
}

/**
 * About what a card of the Generated UI saves. It belongs to the branch of the
 * conversation that is active. No failure is an error, not even that of a
 * request with invalid params: the answer has a `stateError` instead.
 */
export interface GeneratedUiStateRequests {
  [GENERATED_UI_STATE_GET_METHOD]: {
    params: { sessionId: string; cardId: string };
    result: GeneratedUiStateSnapshot | GeneratedUiStateFailure;
  };
  /** Saves nothing when the card does not know the last revision. */
  [GENERATED_UI_STATE_SET_METHOD]: {
    params: GeneratedUiStateSetParams;
    result: GeneratedUiStateWriteResult | GeneratedUiStateFailure;
  };
}

export interface UiNotifications {
  /** A line that a Mod logs, or why one does not run. */
  [MOD_LOG_NOTIFICATION]: {
    params: {
      sessionId: string;
      /** The name of the Mod's extension. */
      plugin: string;
      text: string;
    };
  };
  /**
   * The session has another pull request now, or one less. The child has saved
   * that already; the daemon tells its clients to read the list again.
   */
  [CHILD_NOTIFICATIONS.prBinding]: { params: SessionPrBinding };
}

export type SessionModRowParams = {
  sessionId: string;
  /** The site, such as `AssistantMessage`. */
  component: string;
  /** What the client draws the row with. Each site has its own. */
  props: Record<string, unknown>;
};

/**
 * A session's answer for one row: no hook hears its site, so the client asks
 * no more of the session; its hooks did not answer in time or the session
 * moved on, so it may ask again; or their answer, with `props` to draw only
 * where they rewrote the row.
 */
export type BridgeModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

export interface GeneratedUiStateSnapshot {
  /** `gc_` and 16 to 64 letters, digits, `_` or `-`. */
  cardId: string;
  /** 0 when the card has never been saved. */
  revision: number;
  /** `null` when the card has never been saved. */
  value: unknown;
}

export type GeneratedUiStateSetParams = {
  sessionId: string;
  cardId: string;
  /** The last revision that the card has seen. */
  baseRevision: number;
  value: unknown;
};

export type GeneratedUiStateWriteResult =
  | { outcome: 'saved'; cardId: string; revision: number }
  /** With what is saved. */
  | { outcome: 'stale'; cardId: string; revision: number; value: unknown }
  | { outcome: 'too_large'; cardId: string; limitBytes: number };

export interface GeneratedUiStateFailure {
  stateError: {
    code:
      | 'invalid_card_id'
      | 'invalid_state'
      /** Too many cards of the session have a state. */
      | 'state_card_limit'
      /** Any other failure as well. */
      | 'state_unavailable';
    message: string;
  };
}

export type SessionPrBinding = {
  v: 1;
  sessionId: string;
  pr: { number: number; url: string };
  /** `bind` when it is absent. */
  action?: 'bind' | 'unbind';
};
