/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['cases/**/*.conformance.ts'],
    // A cold child can take a while to start on a busy runner.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
