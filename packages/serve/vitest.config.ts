/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { linuxUnitSequence } from '../../scripts/ci/linux-unit-sequencer.js';

const CORE_SRC = path.resolve(__dirname, '../core/src');

// Vite takes `alias` as an object or as an ordered array of {find,
// replacement}; only the array form accepts a RegExp, and core needs one.
// Order is precedence — the first entry whose `find` matches wins.
const toAliases = (map: Record<string, string>) =>
  Object.entries(map).map(([find, replacement]) => ({ find, replacement }));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@qwen-code\/qwen-code-core\/omni$/,
        replacement: path.resolve(__dirname, '../core/src/omni/index.ts'),
      },
      // Named core subpaths. None of these targets can be derived from the
      // specifier (noFollowOpen lives at utils/no-follow-open.ts), so they
      // have to be matched ahead of the wildcard below. A new named subpath
      // added to packages/cli/tsconfig.json must be added here too, above
      // the wildcard, or the wildcard will claim it and point at a file
      // that does not exist.
      ...toAliases({
        '@qwen-code/qwen-code-core/shellResult': path.resolve(
          __dirname,
          '../core/src/utils/shell-result.ts',
        ),
        '@qwen-code/qwen-code-core/omniPolicyCollection': path.resolve(
          __dirname,
          '../core/src/omni/policy/model-call-collection.ts',
        ),
        '@qwen-code/qwen-code-core/noFollowOpen': path.resolve(
          __dirname,
          '../core/src/utils/no-follow-open.ts',
        ),
        '@qwen-code/qwen-code-core/subSessionConstants': path.resolve(
          __dirname,
          '../core/src/tools/sub-session-constants.ts',
        ),
        '@qwen-code/qwen-code-core/goalWire': path.resolve(
          __dirname,
          '../core/src/goals/goal-wire.ts',
        ),
        '@qwen-code/qwen-code-core/transcriptRecords': path.resolve(
          __dirname,
          '../core/src/utils/transcript-records.ts',
        ),
        '@qwen-code/qwen-code-core/telemetryConstants': path.resolve(
          __dirname,
          '../core/src/telemetry/constants.ts',
        ),
        '@qwen-code/qwen-code-core/userPromptSubmitContext': path.resolve(
          __dirname,
          '../core/src/hooks/user-prompt-submit-context.ts',
        ),
        '@qwen-code/qwen-code-core/memoryScopes': path.resolve(
          __dirname,
          '../core/src/memory/scopes.ts',
        ),
        '@qwen-code/qwen-code-core/toolWriteOrigin': path.resolve(
          __dirname,
          '../core/src/services/tool-write-origin.ts',
        ),
        '@qwen-code/qwen-code-core/envVarResolver': path.resolve(
          __dirname,
          '../core/src/utils/envVarResolver.ts',
        ),
        '@qwen-code/qwen-code-core/storage': path.resolve(
          __dirname,
          '../core/src/config/storage.ts',
        ),
        '@qwen-code/qwen-code-core/atomicFileWrite': path.resolve(
          __dirname,
          '../core/src/utils/atomicFileWrite.ts',
        ),
        '@qwen-code/qwen-code-core/debugLogger': path.resolve(
          __dirname,
          '../core/src/utils/debugLogger.ts',
        ),
        '@qwen-code/qwen-code-core/conversationsRuntimeMarker': path.resolve(
          __dirname,
          '../core/src/utils/conversations-runtime-marker.ts',
        ),
        '@qwen-code/qwen-code-core/subagentRuntime': path.resolve(
          __dirname,
          '../core/src/subagent-runtime.ts',
        ),
      }),
      // Mirrors `"@qwen-code/qwen-code-core/*": ["../core/src/*"]` from
      // packages/cli/tsconfig.json. esbuild reads that paths block when it
      // bundles; Vitest does not read tsconfig paths at all, so this file is
      // the only place the mapping exists for a test run and the two have to
      // be kept in sync by hand. Importing one core module rather than the
      // package root depends on this entry.
      {
        find: /^@qwen-code\/qwen-code-core\/(.*)$/,
        replacement: `${CORE_SRC}/$1`,
      },
      // The package root is matched exactly. Spelled as a string it would
      // also match everything beneath it and rewrite each subpath into a
      // path under index.ts.
      {
        find: /^@qwen-code\/qwen-code-core$/,
        replacement: path.resolve(__dirname, '../core/index.ts'),
      },
      // Mirrors `"@qwen-code/serve/*": ["../serve/src/*"]`, so that CLI
      // tests read the serve package from source and need no build of it.
      {
        find: /^@qwen-code\/serve\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../serve/src')}/$1`,
      },
      // The same for `"@qwen-code/acp-protocol/*": ["../acp-protocol/src/*"]`.
      {
        find: /^@qwen-code\/acp-protocol\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../acp-protocol/src')}/$1`,
      },
      // The same for `"@qwen-code/settings/*": ["../settings/src/*"]`.
      {
        find: /^@qwen-code\/settings\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../settings/src')}/$1`,
      },
      {
        find: '@qwen-code/network-policy',
        replacement: path.resolve(__dirname, '../network-policy/src/index.ts'),
      },
      {
        find: '@qwen-code/acp-bridge/sessionSource',
        replacement: path.resolve(
          __dirname,
          '../acp-bridge/src/session/session-source.ts',
        ),
      },
      ...toAliases({
        // cli's daemon-status-provider.test.ts imports `FakeAgent` /
        // `makeChannel` from acp-bridge's package-private
        // `internal/testUtils` module. This alias overrides the runtime
        // resolution so vitest reads the .ts source directly instead of
        // the build-then-stale `dist/` copy.
        '@qwen-code/acp-bridge/internal/testUtils': path.resolve(
          __dirname,
          '../acp-bridge/src/internal/testUtils.ts',
        ),
        // Same rationale as above: bridgeErrors and status subpaths
        // resolve to dist/ via package.json exports, but tests in the
        // monorepo worktree need the live source (dist may be stale or
        // absent during development).
        '@qwen-code/acp-bridge/bridgeErrors': path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeErrors.ts',
        ),
        '@qwen-code/acp-bridge/status': path.resolve(
          __dirname,
          '../acp-bridge/src/status.ts',
        ),
        '@qwen-code/acp-bridge/bridge': path.resolve(
          __dirname,
          '../acp-bridge/src/bridge.ts',
        ),
        '@qwen-code/acp-bridge/spawnChannel': path.resolve(
          __dirname,
          '../acp-bridge/src/channel/spawnChannel.ts',
        ),
        '@qwen-code/acp-bridge/processRegistry': path.resolve(
          __dirname,
          '../acp-bridge/src/channel/process-registry.ts',
        ),
        '@qwen-code/acp-bridge/daemonMemoryBudget': path.resolve(
          __dirname,
          '../acp-bridge/src/channel/daemon-memory-budget.ts',
        ),
        '@qwen-code/acp-bridge/ndJsonStream': path.resolve(
          __dirname,
          '../acp-bridge/src/channel/ndJsonStream.ts',
        ),
        '@qwen-code/acp-bridge/logRedaction': path.resolve(
          __dirname,
          '../acp-bridge/src/utils/logRedaction.ts',
        ),
        '@qwen-code/acp-bridge/bridgeClient': path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeClient.ts',
        ),
        '@qwen-code/acp-bridge/bridgeOptions': path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeOptions.ts',
        ),
        '@qwen-code/acp-bridge/promptLedger': path.resolve(
          __dirname,
          '../acp-bridge/src/replay/prompt-ledger.ts',
        ),
        '@qwen-code/acp-bridge/bridgeTypes': path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeTypes.ts',
        ),
        '@qwen-code/acp-bridge/bridgeFileSystem': path.resolve(
          __dirname,
          '../acp-bridge/src/bridgeFileSystem.ts',
        ),
        '@qwen-code/acp-bridge/sessionArtifacts': path.resolve(
          __dirname,
          '../acp-bridge/src/session/sessionArtifacts.ts',
        ),
        '@qwen-code/acp-bridge/eventBus': path.resolve(
          __dirname,
          '../acp-bridge/src/eventBus.ts',
        ),
        '@qwen-code/acp-bridge/replayWindowLimits': path.resolve(
          __dirname,
          '../acp-bridge/src/replay/replayWindowLimits.ts',
        ),
        '@qwen-code/acp-bridge/transcriptReplay': path.resolve(
          __dirname,
          '../acp-bridge/src/replay/transcript-replay.ts',
        ),
        '@qwen-code/acp-bridge/workspacePaths': path.resolve(
          __dirname,
          '../acp-bridge/src/utils/workspacePaths.ts',
        ),
        '@qwen-code/acp-bridge/externalToolGuard': path.resolve(
          __dirname,
          '../acp-bridge/src/permission/externalToolGuard.ts',
        ),
        '@qwen-code/audio-capture': path.resolve(
          __dirname,
          '../audio-capture/src/index.ts',
        ),
        '@qwen-code/sdk/daemon/capabilities': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/capabilities.ts',
        ),
        '@qwen-code/sdk/daemon/pwa-assets': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/pwa-assets.ts',
        ),
        '@qwen-code/sdk/daemon/transcript': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/transcript.ts',
        ),
        '@qwen-code/sdk/daemon/ui/transcript': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/ui/transcript.ts',
        ),
        '@qwen-code/sdk/daemon/ui': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/ui/index.ts',
        ),
        '@qwen-code/sdk/daemon/types': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/types.ts',
        ),
        '@qwen-code/sdk/daemon': path.resolve(
          __dirname,
          '../sdk-typescript/src/daemon/index.ts',
        ),
      }),
    ],
  },
  test: {
    sequence: linuxUnitSequence,
    // See packages/core/vitest.config.ts: raise the per-test ceiling above
    // vitest's 5s default so I/O-bound tests (e.g. the workspace registration
    // store's tempdir round-trip) don't blow it purely under CI contention.
    // The macOS nightly hosts are as contended as the ECS pool, so they get
    // the same ceiling (keyed on the runner, like hookTimeout below). Owning
    // it here lets the SubscriptionDialog suite drop its runtime vi.setConfig,
    // which would otherwise outrank the autofix gate's --testTimeout (R4-1).
    testTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      process.env['RUNNER_OS'] === 'macOS'
        ? 60_000
        : 15_000,
    // The macOS nightly hosts are as contended as the ECS pool (3 cores,
    // parallel shards): Session.test.ts's afterEach dispose exceeded the
    // 10s default hook budget there (run 43562547824, "Hook timed out in
    // 10000ms"). Give those hosts the same ceiling the pool already gets —
    // keyed on the runner, not on process.platform, so a developer's Mac
    // keeps vitest's 10s default. RUNNER_OS is the signal
    // integration-tests/ready-prompt-budget.ts already reads.
    hookTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      process.env['RUNNER_OS'] === 'macOS'
        ? 60_000
        : undefined,
    // ECS hosts run several jobs at once; leave capacity for neighboring jobs.
    maxWorkers: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? '25%'
      : undefined,
    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/cypress/**'],
    // Terminal app: run under node. Only files that need a document (the
    // @testing-library/react renderHook suites and a few DOM-touching UI
    // tests) opt into jsdom with a `// @vitest-environment jsdom` control
    // comment; vitest reads it from the file itself. Creating a jsdom per
    // file cost 0.2–0.5s each, a tenth of the suite, while nine files in
    // ten never touched the DOM.
    environment: 'node',
    globals: true,
    reporters: ['default', 'junit'],
    silent: true,
    outputFile: {
      junit: 'junit.xml',
    },
    setupFiles: ['./test-setup.ts'],
    // Fail fast with an actionable message when workspace dist/ output or
    // generated files are missing (fresh clone, new worktree, deep clean).
    // See scripts/vitest-global-setup.js and issue #9149.
    // Resolved against this config file (not vitest's root/cwd) so the guard
    // also loads when vitest is launched from elsewhere with --config.
    globalSetup: [
      path.resolve(__dirname, '../../scripts/vitest-global-setup.js'),
      path.resolve(__dirname, '../../scripts/vitest-qwen-home-pin.ts'),
    ],
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
    coverage: {
      // CI collects coverage only where something keeps it: the post-merge
      // run on main, which ci.yml marks with QWEN_CI_COVERAGE=1 and whose
      // reports it uploads. Pull-request runs skip it — nothing read those
      // reports, and v8 instrumentation plus the per-file merge on the main
      // thread cost about a fifth of the suite's wall time. Local runs keep
      // coverage.
      enabled: !process.env.CI || process.env['QWEN_CI_COVERAGE'] === '1',
      provider: 'v8',
      reportsDirectory: './coverage',
      include: ['src/**/*'],
      reporter: [
        ['text', { file: 'full-text-summary.txt' }],
        'html',
        'json',
        'lcov',
        'cobertura',
        ['json-summary', { outputFile: 'coverage-summary.json' }],
      ],
    },
    server: {
      deps: {
        inline: [/@qwen-code\/qwen-code-core/],
      },
    },
  },
});
