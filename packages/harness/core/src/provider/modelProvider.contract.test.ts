/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expectTypeOf, it } from 'vitest';
import type { ModelProvider } from './modelProvider.js';
import type { RetryDelay } from '../utils/delay.js';
import type {
  ModelExecutionControl,
  ModelStreamRequest,
} from './modelStreamRequest.js';
import type { ModelStreamResponse } from './modelStreamResponse.js';
import type { ModelSelectContext } from './model/modelSelectContext.js';
import type { ModelSelectResult } from './model/modelSelection.js';

// Every model call goes through `select` then `inference`. Changing either
// signature (parameters, return shape or types) needs the user's explicit
// confirmation first; update this pin in the same change once confirmed.
it('pins the ModelProvider select/inference contract', () => {
  expectTypeOf<ModelExecutionControl>().toEqualTypeOf<{
    readonly signal?: AbortSignal;
    readonly retryDelay?: RetryDelay;
  }>();
  expectTypeOf<ModelProvider['select']>().toEqualTypeOf<
    (context: ModelSelectContext) => Promise<ModelSelectResult>
  >();
  expectTypeOf<ModelProvider['inference']>().toEqualTypeOf<
    (request: ModelStreamRequest) => Promise<ModelStreamResponse>
  >();
});
