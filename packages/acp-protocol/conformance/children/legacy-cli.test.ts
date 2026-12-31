/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import legacyCli from './legacy-cli.js';

// The protocol describes what this child does, so a case it cannot pass is a
// mistake in the case.
it('has nothing the old child does not support', () => {
  expect(legacyCli.unsupported).toEqual({});
});
