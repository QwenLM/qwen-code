/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export const promptIdContext = new AsyncLocalStorage<string>();
export const toolCallIdContext = new AsyncLocalStorage<string>();
export const todoWorkChainContext = new AsyncLocalStorage<string>();

export function runInToolCallContext<T>(
  promptId: string,
  callId: string,
  fn: () => T,
): T {
  return promptIdContext.run(promptId, () => toolCallIdContext.run(callId, fn));
}
