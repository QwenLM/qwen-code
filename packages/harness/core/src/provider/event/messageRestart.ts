/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelMessageStartEvent } from './modelStreamEvent.js';

// Internal to the live pipeline. Only the wire decoder can validate a
// replacement (it also sees unprojected server tools). The symbol is omitted
// by structuredClone/JSON and never becomes part of SDK or replay payloads.
export const REPLACES_MESSAGE = Symbol('replacesMessage');

export interface MessageReplacement {
  readonly id: string;
  readonly openIndexes: readonly number[];
}

export function replacementOf(
  event: ModelMessageStartEvent & {
    readonly [REPLACES_MESSAGE]?: MessageReplacement;
  },
) {
  return event[REPLACES_MESSAGE];
}
