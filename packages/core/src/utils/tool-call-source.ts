/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface ToolCallSource {
  kind: 'code_mode';
  signal?: AbortSignal;
}

const sourceStorage = new AsyncLocalStorage<
  ToolCallSource | { kind: 'code_mode_fields' }
>();

// ACP historically executes some nested tools using their Direct text formatting.
export function runWithCodeModeFields<T>(callback: () => T): T {
  return sourceStorage.run({ kind: 'code_mode_fields' }, callback);
}

export type ProducerFields = Record<string, unknown> &
  Partial<Record<'callId' | 'name' | 'status' | 'output' | 'content', never>>;

export function wantsCodeModeFields(): boolean {
  return sourceStorage.getStore() !== undefined;
}

export function codeModeFields(build: () => ProducerFields): {
  codeModeData?: { fields: ProducerFields };
} {
  return wantsCodeModeFields() ? { codeModeData: { fields: build() } } : {};
}

export function runWithToolCallSource<T>(
  source: ToolCallSource,
  callback: () => T,
): T {
  return sourceStorage.run(source, callback);
}

export function getCurrentToolCallSource(): ToolCallSource | undefined {
  const source = sourceStorage.getStore();
  return source?.kind === 'code_mode' ? source : undefined;
}
