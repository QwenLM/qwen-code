/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Core is read from source, as in packages/cli/vitest.config.ts, so these
    // tests need no build.
    alias: [
      // A named core subpath cannot be derived from its specifier, so it is
      // matched ahead of the wildcard, as in packages/cli/vitest.config.ts.
      {
        find: '@qwen-code/qwen-code-core/conversationsRuntimeMarker',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/conversations-runtime-marker.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/envVarResolver',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/envVarResolver.ts',
        ),
      },
      {
        find: /^@qwen-code\/qwen-code-core\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src')}/$1`,
      },
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    reporters: ['default', 'junit'],
    outputFile: {
      junit: 'junit.xml',
    },
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
    testTimeout: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? 60_000
      : undefined,
  },
});
