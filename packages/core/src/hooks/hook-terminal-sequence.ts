/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { HookExecutionResult } from './types.js';

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

export type HookTerminalSequenceSink = (terminalSequence: string) => void;

// Keyed by Config, not by HookSystem: a frontend registers when it starts, and
// a session that starts with hooks disabled creates its hook system later.
const sinks = new WeakMap<Config, HookTerminalSequenceSink>();
const deliveryCondition = new AsyncLocalStorage<(() => boolean) | undefined>();

/** Limit delivery for one hook invocation without interrupting the hook. */
export function withHookTerminalSequenceCondition<T>(
  shouldDeliver: (() => boolean) | undefined,
  run: () => T,
): T {
  return deliveryCondition.run(shouldDeliver, run);
}

/**
 * Registers where hook `terminalSequence` values go for this Config. Only a
 * frontend that owns a terminal registers one; without a sink they are
 * dropped. Returns a function that removes this sink.
 */
export function setHookTerminalSequenceSink(
  config: Config,
  sink: HookTerminalSequenceSink,
): () => void {
  sinks.set(config, sink);
  return () => {
    if (sinks.get(config) === sink) sinks.delete(config);
  };
}

/**
 * Passes each hook's `terminalSequence` to the sink separately, so the sink
 * can reject one hook's value without dropping the others.
 */
export function emitHookTerminalSequences(
  config: Config,
  results: readonly HookExecutionResult[],
): void {
  const sink = sinks.get(config);
  if (!sink || deliveryCondition.getStore()?.() === false) return;
  for (const result of results) {
    const sequence = result.output?.terminalSequence;
    if (typeof sequence !== 'string' || sequence.length === 0) continue;
    // A display side effect must not turn the event into a hook failure.
    try {
      sink(sequence);
    } catch (error) {
      debugLogger.debug(`Hook terminalSequence dropped: ${String(error)}`);
    }
  }
}
