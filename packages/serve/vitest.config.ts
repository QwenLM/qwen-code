/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Core, the bridge and settings are read from source, as in
    // packages/cli/vitest.config.ts, so these tests need no build. A named
    // core subpath comes before the wildcard, which would otherwise claim it.
    alias: [
      {
        find: '@qwen-code/qwen-code-core/subSessionConstants',
        replacement: path.resolve(
          __dirname,
          '../core/src/tools/sub-session-constants.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/atomicFileWrite',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/atomicFileWrite.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/subagentRuntime',
        replacement: path.resolve(__dirname, '../core/src/subagent-runtime.ts'),
      },
      // Named subpaths the settings layer imports.
      {
        find: '@qwen-code/qwen-code-core/envVarResolver',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/envVarResolver.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/conversationsRuntimeMarker',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/conversations-runtime-marker.ts',
        ),
      },
      {
        find: /^@qwen-code\/qwen-code-core\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src')}/$1`,
      },
      {
        find: /^@qwen-code\/settings\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../settings/src')}/$1`,
      },
      {
        find: '@qwen-code/network-policy',
        replacement: path.resolve(__dirname, '../network-policy/src/index.ts'),
      },
      {
        find: '@qwen-code/acp-bridge/bridgeOptions',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeOptions.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/logRedaction',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/logRedaction.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/sessionSource',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/session-source.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/ndJsonStream',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/ndJsonStream.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/processRegistry',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/process-registry.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/spawnChannel',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/spawnChannel.ts',
        ),
      },
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    reporters: ['default', 'junit'],
    outputFile: {
      junit: 'junit.xml',
    },
    coverage: {
      enabled: !process.env['CI'] || process.env['QWEN_CI_COVERAGE'] === '1',
      provider: 'v8',
      include: [
        'src/support/config/advisor-model.ts',
        'src/support/config/approval-project-root.ts',
        'src/support/config/hook-approvals.ts',
        'src/support/config/mcpApprovals.ts',
        'src/support/config/mcpServers.ts',
        'src/support/config/normalizeDisabledTools.ts',
        'src/support/external-agents/acp-subagent-executor.ts',
        'src/support/external-agents/codex-subagent-executor.ts',
        'src/support/i18n/index.ts',
        'src/support/i18n/languageUtils.ts',
        'src/support/i18n/mustTranslateKeys.ts',
        'src/support/i18n/translationDict.ts',
        'src/support/services/voice-keyterms.ts',
        'src/support/services/voice-model.ts',
        'src/support/services/voice-service.ts',
        'src/support/services/voice-transcriber.ts',
        'src/support/utils/container-installation.ts',
        'src/support/utils/resolvePath.ts',
        'src/support/utils/runBudget.ts',
        'src/support/utils/terminal-text.ts',
      ],
      reporter: [
        ['text', { file: 'full-text-summary.txt' }],
        'html',
        'json',
        'lcov',
        'cobertura',
        ['json-summary', { outputFile: 'coverage-summary.json' }],
      ],
    },
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
    testTimeout: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? 60_000
      : undefined,
  },
});
