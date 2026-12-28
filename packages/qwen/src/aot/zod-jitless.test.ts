/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';

it('turns on the jitless parsers of zod', async () => {
  await import('./zod-jitless.js');
  const { config } = await import('zod');
  expect(config().jitless).toBe(true);
});
