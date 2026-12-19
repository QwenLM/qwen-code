/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { expect, it } from 'vitest';
import { createRecoveryChunkBuffer } from './recovery-chunks.js';
import { setToolCallPreparations } from './tool-call-preparation.js';

it('buffers a preparation-only recovery chunk until the attempt commits', () => {
  const buffer = createRecoveryChunkBuffer();
  const chunk = {} as GenerateContentResponse;
  setToolCallPreparations(chunk, [{ callId: 'call-1', toolName: 'read_file' }]);

  const successor = { candidates: [] } as unknown as GenerateContentResponse;
  expect(buffer.defer(successor)).toBe(false);
  expect(buffer.defer(chunk)).toBe(true);
  expect(buffer.defer(successor)).toBe(true);
  expect(buffer.values).toEqual([chunk, successor]);
  buffer.clear();
  expect(buffer.values).toEqual([]);
  expect(buffer.defer(successor)).toBe(false);
});
