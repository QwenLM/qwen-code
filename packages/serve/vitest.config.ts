/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { linuxUnitSequence } from '../../scripts/ci/linux-unit-sequencer.js';

export default defineConfig({
  resolve: {
    // Core, the bridge, the SDK and settings are read from source, as in
    // packages/cli/vitest.config.ts; the SDK's protocol package and the HTML
    // templates come from their builds, as they do for the CLI's tests. A
    // named core subpath comes before the wildcard, which would otherwise
    // claim it.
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
      // Named subpaths the ACP history replay imports, itself or through the
      // bridge modules it imports.
      {
        find: '@qwen-code/qwen-code-core/shellResult',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/shell-result.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/transcriptRecords',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/transcript-records.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/telemetryConstants',
        replacement: path.resolve(
          __dirname,
          '../core/src/telemetry/constants.ts',
        ),
      },
      {
        find: '@qwen-code/qwen-code-core/goalWire',
        replacement: path.resolve(__dirname, '../core/src/goals/goal-wire.ts'),
      },
      {
        find: '@qwen-code/qwen-code-core/noFollowOpen',
        replacement: path.resolve(
          __dirname,
          '../core/src/utils/no-follow-open.ts',
        ),
      },
      {
        find: /^@qwen-code\/qwen-code-core\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src')}/$1`,
      },
      // SDK subpaths from source, as tsconfig.json maps them. An entry also
      // matches the paths under it, so a longer path comes before its prefix.
      {
        find: '@qwen-code/sdk/daemon/ui/transcript',
        replacement: path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/ui/transcript.ts',
        ),
      },
      {
        find: '@qwen-code/sdk/daemon/ui',
        replacement: path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/ui/index.ts',
        ),
      },
      {
        find: '@qwen-code/sdk/daemon/transcript',
        replacement: path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/transcript.ts',
        ),
      },
      {
        find: '@qwen-code/sdk/daemon/types',
        replacement: path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/types.ts',
        ),
      },
      {
        find: '@qwen-code/sdk/daemon',
        replacement: path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/index.ts',
        ),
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
          '../acp-bridge/src/utils/logRedaction.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/sessionSource',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/session/session-source.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/ndJsonStream',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/channel/ndJsonStream.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/processRegistry',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/channel/process-registry.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/spawnChannel',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/channel/spawnChannel.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/bridgeClient',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeClient.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/bridgeTypes',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeTypes.ts',
        ),
      },
      {
        find: '@qwen-code/acp-bridge/transcriptReplay',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/replay/transcript-replay.ts',
        ),
      },
    ],
  },
  test: {
    // The test options of packages/cli/vitest.config.ts (see the reasons
    // there): the daemon's tests run under them today and move here with
    // block M of #19476.
    sequence: linuxUnitSequence,
    testTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      process.env['RUNNER_OS'] === 'macOS'
        ? 60_000
        : 15_000,
    hookTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      process.env['RUNNER_OS'] === 'macOS'
        ? 60_000
        : undefined,
    maxWorkers: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? '25%'
      : undefined,
    include: ['src/**/*.test.ts'],
    environment: 'node',
    globals: true,
    reporters: ['default', 'junit'],
    silent: true,
    outputFile: {
      junit: 'junit.xml',
    },
    setupFiles: ['./test-setup.ts'],
    globalSetup: [
      path.resolve(__dirname, '../../scripts/vitest-global-setup.js'),
      path.resolve(__dirname, '../../scripts/vitest-qwen-home-pin.ts'),
    ],
    coverage: {
      enabled: !process.env['CI'] || process.env['QWEN_CI_COVERAGE'] === '1',
      provider: 'v8',
      include: [
        'src/support/acp-integration/session/acp-tool-result-text-projection.ts',
        'src/support/acp-integration/session/emitters/PlanEmitter.ts',
        'src/support/acp-integration/session/emitters/base-emitter.ts',
        'src/support/acp-integration/session/emitters/tool-call-emitter.ts',
        'src/support/acp-integration/session/history-replay-page.ts',
        'src/support/acp-integration/session/history-replayer.ts',
        'src/support/acp-integration/session/types.ts',
        'src/support/commands/autofix-pr/activity.ts',
        'src/support/commands/autofix-pr/cleanup.ts',
        'src/support/commands/autofix-pr/fix.ts',
        'src/support/commands/autofix-pr/refusal.ts',
        'src/support/commands/autofix-pr/schedule.ts',
        'src/support/commands/autofix-pr/state.ts',
        'src/support/commands/autofix-pr/status.ts',
        'src/support/commands/autofix-pr/watch-profile.ts',
        'src/support/commands/autofix-pr/worktree.ts',
        'src/support/commands/channel/channel-cwd.ts',
        'src/support/commands/channel/channel-registry.ts',
        'src/support/commands/channel/config-utils.ts',
        'src/support/commands/channel/observed-contact-store.ts',
        'src/support/commands/channel/runtime.ts',
        'src/support/commands/review/lib/gh-auth-error.ts',
        'src/support/commands/review/lib/gh-hostname.ts',
        'src/support/commands/review/lib/gh-owner-repo.ts',
        'src/support/commands/review/lib/git.ts',
        'src/support/commands/review/lib/inert-text.ts',
        'src/support/commands/review/lib/paths.ts',
        'src/support/commands/review/lib/review-mount.ts',
        'src/support/commands/review/lib/shell-quote.ts',
        'src/support/config/advisor-model.ts',
        'src/support/config/agent-execution.ts',
        'src/support/config/approval-project-root.ts',
        'src/support/config/config.ts',
        'src/support/config/generated-ui-settings.ts',
        'src/support/config/hook-approvals.ts',
        'src/support/config/mcpApprovals.ts',
        'src/support/config/mcpServers.ts',
        'src/support/config/normalizeDisabledTools.ts',
        'src/support/config/sandboxConfig.ts',
        'src/support/external-agents/acp-subagent-executor.ts',
        'src/support/external-agents/codex-subagent-executor.ts',
        'src/support/i18n/index.ts',
        'src/support/i18n/languageUtils.ts',
        'src/support/i18n/mustTranslateKeys.ts',
        'src/support/i18n/translationDict.ts',
        'src/support/nonInteractive/tool-result-boundary-diagnostics.ts',
        'src/support/nonInteractive/types.ts',
        'src/support/serve/stat-cache-utils.ts',
        'src/support/services/voice-keyterms.ts',
        'src/support/services/voice-model.ts',
        'src/support/services/voice-service.ts',
        'src/support/services/voice-transcriber.ts',
        'src/support/services/web-shell-brand.ts',
        'src/support/ui/utils/export/collect.ts',
        'src/support/ui/utils/export/export-transcript-document.ts',
        'src/support/ui/utils/export/formatters/html.ts',
        'src/support/ui/utils/export/formatters/json.ts',
        'src/support/ui/utils/export/formatters/jsonl.ts',
        'src/support/ui/utils/export/formatters/markdown.ts',
        'src/support/ui/utils/export/html-script-data.ts',
        'src/support/ui/utils/export/index.ts',
        'src/support/ui/utils/export/markdown-document-policy.ts',
        'src/support/ui/utils/export/normalize.ts',
        'src/support/ui/utils/export/types.ts',
        'src/support/ui/utils/export/utils.ts',
        'src/support/ui/utils/history-gap-notice.ts',
        'src/support/utils/chat-record-tool-call-id.ts',
        'src/support/utils/container-installation.ts',
        'src/support/utils/container-policy.ts',
        'src/support/utils/events.ts',
        'src/support/utils/interactive-mode.ts',
        'src/support/utils/json-string-byte-projection.ts',
        'src/support/utils/paths.ts',
        'src/support/utils/resolvePath.ts',
        'src/support/utils/runBudget.ts',
        'src/support/utils/terminal-text.ts',
        'src/support/utils/truncatedDiffPreview.ts',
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
    server: {
      deps: {
        inline: [/@qwen-code\/qwen-code-core/],
      },
    },
  },
});
