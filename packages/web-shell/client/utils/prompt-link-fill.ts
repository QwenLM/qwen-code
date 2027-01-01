/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { invertedEffects } from '@codemirror/commands';
import { StateEffect, type Transaction } from '@codemirror/state';

export interface PromptLinkFillMarker {
  readonly token: string;
  readonly active: boolean;
}

export interface ComposerTextReplacementOptions {
  readonly focus?: boolean;
  readonly isolateHistory?: boolean;
  readonly fillToken?: string;
  readonly prepend?: boolean;
  readonly exitShellMode?: boolean;
  readonly allowQuotes?: boolean;
  readonly suppressHistory?: boolean;
}

export const promptLinkFillEffect = StateEffect.define<PromptLinkFillMarker>();

export function withPromptLinkFillEffect(
  baseEffect: StateEffect<unknown> | null,
  options?: ComposerTextReplacementOptions,
): StateEffect<unknown>[] {
  const effects: StateEffect<unknown>[] = baseEffect ? [baseEffect] : [];
  if (options?.fillToken) {
    effects.push(
      promptLinkFillEffect.of({ token: options.fillToken, active: true }),
    );
  }
  return effects;
}

export const promptLinkFillInvertedEffects = invertedEffects.of((tr) => {
  const inverted: StateEffect<PromptLinkFillMarker>[] = [];
  for (const effect of tr.effects) {
    if (effect.is(promptLinkFillEffect)) {
      inverted.push(
        promptLinkFillEffect.of({
          token: effect.value.token,
          active: !effect.value.active,
        }),
      );
    }
  }
  return inverted;
});

export function collectPromptLinkFillMarkers(
  transactions: readonly Transaction[],
): PromptLinkFillMarker[] {
  const markers: PromptLinkFillMarker[] = [];
  for (const tr of transactions) {
    for (const effect of tr.effects) {
      if (effect.is(promptLinkFillEffect)) markers.push(effect.value);
    }
  }
  return markers;
}

let nextPromptLinkFillToken = 0;

export function createPromptLinkFillToken(): string {
  nextPromptLinkFillToken += 1;
  return `prompt-link-fill-${nextPromptLinkFillToken}`;
}
