/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import path from 'node:path';
import { linuxUnitSequence } from '../../scripts/ci/linux-unit-sequencer.js';

const CORE_SRC = path.resolve(__dirname, '../core/src');
const CORE_DIST = path.resolve(__dirname, '../core/dist');
const CORE_DIST_SRC = path.join(CORE_DIST, 'src');
const ACP_PROTOCOL_SRC = path.resolve(__dirname, '../acp-protocol/src');
const ACP_PROTOCOL_DIST = path.resolve(__dirname, '../acp-protocol/dist');
const SETTINGS_SRC = path.resolve(__dirname, '../settings/src');
const SETTINGS_DIST = path.resolve(__dirname, '../settings/dist');
const NETWORK_POLICY_SRC = path.resolve(__dirname, '../network-policy/src');
const NETWORK_POLICY_DIST = path.resolve(__dirname, '../network-policy/dist');
const ACP_BRIDGE_SRC = path.resolve(__dirname, '../acp-bridge/src');
const ACP_BRIDGE_DIST = path.resolve(__dirname, '../acp-bridge/dist');

// Vite takes `alias` as an object or as an ordered array of {find,
// replacement}; only the array form accepts a RegExp, and core needs one.
// Order is precedence — the first entry whose `find` matches wins.
// Keep quoted `'@qwen-code/...':` keys in the maps below so
// scripts/vitest-global-setup.js's aliasedSpecifiers() stays in sync.
const toAliases = (map: Record<string, string>) =>
  Object.entries(map).map(([find, replacement]) => ({ find, replacement }));

const toSourceOrDistAliases = (
  map: Record<string, string>,
  useDist: boolean,
  srcRoot: string,
  distRoot: string,
) =>
  Object.entries(map).map(([find, rel]) => ({
    find,
    replacement: path.resolve(
      useDist ? distRoot : srcRoot,
      useDist ? rel.replace(/\.ts$/, '.js') : rel,
    ),
  }));

// Named core subpaths. None of these targets can be derived from the
// specifier (noFollowOpen lives at utils/no-follow-open.ts), so they
// have to be matched ahead of the wildcard below. Every entry mirrors
// packages/core/package.json exports 1:1 under dist/src/*.js when
// QWEN_CI_USE_BUILT_CORE=1 is active.
const CORE_NAMED_SUBPATH_ALIASES: Record<string, string> = {
  '@qwen-code/qwen-code-core/shellResult': 'utils/shell-result.ts',
  '@qwen-code/qwen-code-core/omniPolicyCollection':
    'omni/policy/model-call-collection.ts',
  '@qwen-code/qwen-code-core/noFollowOpen': 'utils/no-follow-open.ts',
  '@qwen-code/qwen-code-core/subSessionConstants':
    'tools/sub-session-constants.ts',
  '@qwen-code/qwen-code-core/goalWire': 'goals/goal-wire.ts',
  '@qwen-code/qwen-code-core/transcriptRecords': 'utils/transcript-records.ts',
  '@qwen-code/qwen-code-core/telemetryConstants': 'telemetry/constants.ts',
  '@qwen-code/qwen-code-core/userPromptSubmitContext':
    'hooks/user-prompt-submit-context.ts',
  '@qwen-code/qwen-code-core/memoryScopes': 'memory/scopes.ts',
  '@qwen-code/qwen-code-core/toolWriteOrigin': 'services/tool-write-origin.ts',
  '@qwen-code/qwen-code-core/envVarResolver': 'utils/envVarResolver.ts',
  '@qwen-code/qwen-code-core/storage': 'config/storage.ts',
  '@qwen-code/qwen-code-core/atomicFileWrite': 'utils/atomicFileWrite.ts',
  '@qwen-code/qwen-code-core/debugLogger': 'utils/debugLogger.ts',
  '@qwen-code/qwen-code-core/conversationsRuntimeMarker':
    'utils/conversations-runtime-marker.ts',
  '@qwen-code/qwen-code-core/subagentRuntime': 'subagent-runtime.ts',
};

const ACP_BRIDGE_NAMED_SUBPATH_ALIASES: Record<string, string> = {
  '@qwen-code/acp-bridge/internal/testUtils': 'internal/testUtils.ts',
  '@qwen-code/acp-bridge/bridgeErrors': 'bridgeErrors.ts',
  '@qwen-code/acp-bridge/status': 'status.ts',
  '@qwen-code/acp-bridge/bridge': 'bridge.ts',
  '@qwen-code/acp-bridge/spawnChannel': 'channel/spawnChannel.ts',
  '@qwen-code/acp-bridge/processRegistry': 'channel/process-registry.ts',
  '@qwen-code/acp-bridge/daemonMemoryBudget': 'channel/daemon-memory-budget.ts',
  '@qwen-code/acp-bridge/ndJsonStream': 'channel/ndJsonStream.ts',
  '@qwen-code/acp-bridge/logRedaction': 'utils/logRedaction.ts',
  '@qwen-code/acp-bridge/bridgeClient': 'bridgeClient.ts',
  '@qwen-code/acp-bridge/bridgeOptions': 'bridgeOptions.ts',
  '@qwen-code/acp-bridge/promptLedger': 'replay/prompt-ledger.ts',
  '@qwen-code/acp-bridge/bridgeTypes': 'bridgeTypes.ts',
  '@qwen-code/acp-bridge/bridgeFileSystem': 'bridgeFileSystem.ts',
  '@qwen-code/acp-bridge/sessionArtifacts': 'session/sessionArtifacts.ts',
  '@qwen-code/acp-bridge/eventBus': 'eventBus.ts',
  '@qwen-code/acp-bridge/replayWindowLimits': 'replay/replayWindowLimits.ts',
  '@qwen-code/acp-bridge/transcriptReplay': 'replay/transcript-replay.ts',
  '@qwen-code/acp-bridge/workspacePaths': 'utils/workspacePaths.ts',
  '@qwen-code/acp-bridge/externalToolGuard': 'permission/externalToolGuard.ts',
};

// Opt-in CI fast path (`QWEN_CI_USE_BUILT_CORE=1`): point workspace dependency
// aliases at pre-compiled `dist/*.js` when built outputs exist on disk,
// avoiding Vite/esbuild TypeScript compilation and `.js` -> `.ts` resolution
// fallback across hundreds of core/bridge/settings modules on every worker.
// Kept explicitly opt-in (never auto-activated on `CI=true` alone) because
// `qwen-autofix.yml` runs detached pre-round baseline/bite checks with
// `CI=true` while gitignored `dist/` still carries the round's build.
export function resolveServeWorkspaceAliases({
  env = process.env,
  existsSync = fs.existsSync,
}: {
  env?: NodeJS.ProcessEnv;
  existsSync?: (target: string) => boolean;
} = {}) {
  const wantBuiltDeps = env['QWEN_CI_USE_BUILT_CORE'] === '1';
  const useBuiltCore =
    wantBuiltDeps &&
    existsSync(path.join(CORE_DIST, 'index.js')) &&
    existsSync(CORE_DIST_SRC);
  const useBuiltAcpProtocol =
    wantBuiltDeps &&
    existsSync(path.join(ACP_PROTOCOL_DIST, 'child/methods.js'));
  const useBuiltSettings =
    wantBuiltDeps && existsSync(path.join(SETTINGS_DIST, 'config/settings.js'));
  const useBuiltNetworkPolicy =
    wantBuiltDeps && existsSync(path.join(NETWORK_POLICY_DIST, 'index.js'));
  const useBuiltAcpBridge =
    wantBuiltDeps &&
    existsSync(path.join(ACP_BRIDGE_DIST, 'index.js')) &&
    existsSync(path.join(ACP_BRIDGE_DIST, 'internal/testUtils.js'));

  return [
    {
      find: /^@qwen-code\/qwen-code-core\/omni$/,
      replacement: useBuiltCore
        ? path.join(CORE_DIST_SRC, 'omni/index.js')
        : path.join(CORE_SRC, 'omni/index.ts'),
    },
    ...toSourceOrDistAliases(
      CORE_NAMED_SUBPATH_ALIASES,
      useBuiltCore,
      CORE_SRC,
      CORE_DIST_SRC,
    ),
    // Mirrors `"@qwen-code/qwen-code-core/*": ["../core/src/*"]` (or compiled
    // `../core/dist/src/*` when QWEN_CI_USE_BUILT_CORE=1). Importing one core
    // module rather than the package root depends on this entry, and keeping
    // the canonical target file identical to the named aliases above preserves
    // Vitest `vi.mock()` identity across both specifier spellings.
    {
      find: /^@qwen-code\/qwen-code-core\/(.*)$/,
      replacement: `${useBuiltCore ? CORE_DIST_SRC : CORE_SRC}/$1`,
    },
    // The package root is matched exactly. Spelled as a string it would
    // also match everything beneath it and rewrite each subpath into a
    // path under index.ts / index.js.
    {
      find: /^@qwen-code\/qwen-code-core$/,
      replacement: useBuiltCore
        ? path.join(CORE_DIST, 'index.js')
        : path.resolve(__dirname, '../core/index.ts'),
    },
    // Mirrors `"@qwen-code/serve/*": ["../serve/src/*"]`, so that serve
    // tests read the serve package itself from source.
    {
      find: /^@qwen-code\/serve\/(.*)$/,
      replacement: `${path.resolve(__dirname, '../serve/src')}/$1`,
    },
    // The same for `"@qwen-code/acp-protocol/*"`.
    {
      find: /^@qwen-code\/acp-protocol\/(.*)$/,
      replacement: `${useBuiltAcpProtocol ? ACP_PROTOCOL_DIST : ACP_PROTOCOL_SRC}/$1`,
    },
    // The same for `"@qwen-code/settings/*"`.
    {
      find: /^@qwen-code\/settings\/(.*)$/,
      replacement: `${useBuiltSettings ? SETTINGS_DIST : SETTINGS_SRC}/$1`,
    },
    {
      find: '@qwen-code/network-policy',
      replacement: useBuiltNetworkPolicy
        ? path.join(NETWORK_POLICY_DIST, 'index.js')
        : path.join(NETWORK_POLICY_SRC, 'index.ts'),
    },
    {
      find: '@qwen-code/acp-bridge/sessionSource',
      replacement: useBuiltAcpBridge
        ? path.join(ACP_BRIDGE_DIST, 'session/session-source.js')
        : path.join(ACP_BRIDGE_SRC, 'session/session-source.ts'),
    },
    ...toSourceOrDistAliases(
      ACP_BRIDGE_NAMED_SUBPATH_ALIASES,
      useBuiltAcpBridge,
      ACP_BRIDGE_SRC,
      ACP_BRIDGE_DIST,
    ),
    ...toAliases({
      '@qwen-code/audio-capture': path.resolve(
        __dirname,
        '../audio-capture/src/index.ts',
      ),
      // Keep sdk-typescript on source aliases: package.json exports neither a
      // runtime entry for `./daemon/types` nor `./daemon/ui/transcript`.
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
  ];
}

export default defineConfig({
  resolve: {
    alias: resolveServeWorkspaceAliases(),
  },
  test: {
    sequence: linuxUnitSequence,
    // See packages/core/vitest.config.ts: raise the per-test ceiling above
    // vitest's 5s default so I/O-bound tests (e.g. the workspace registration
    // store's tempdir round-trip) don't blow it purely under CI contention.
    // The macOS and Windows nightly hosts are as contended as the ECS pool, so
    // they get the same ceiling (keyed on the runner, like hookTimeout below).
    // Owning it here lets the SubscriptionDialog suite drop its runtime
    // vi.setConfig, which would otherwise outrank the autofix gate's
    // --testTimeout (R4-1).
    testTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      ['macOS', 'Windows'].includes(process.env['RUNNER_OS'] ?? '')
        ? 60_000
        : 15_000,
    // The macOS nightly hosts are as contended as the ECS pool (3 cores,
    // parallel shards): Session.test.ts's afterEach dispose exceeded the
    // 10s default hook budget there (run 43562547824, "Hook timed out in
    // 10000ms"). Give those hosts, and the Windows ones, the same ceiling the
    // pool already gets — keyed on the runner, not on process.platform, so a
    // developer's machine keeps vitest's 10s default. RUNNER_OS is the signal
    // integration-tests/ready-prompt-budget.ts already reads.
    hookTimeout:
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-') ||
      ['macOS', 'Windows'].includes(process.env['RUNNER_OS'] ?? '')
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
    // Keep `@qwen-code/qwen-code-core` inlined through vite-node even under
    // QWEN_CI_USE_BUILT_CORE=1. Externalizing core to native Node ESM breaks
    // core-to-core vi.mock() interception (164 mocks across 62 core specifiers,
    // including debugLogger/storage/managed-session-records/atomicFileWrite and
    // session-tracing `{ spy: true }`), breaks cross-package acp-bridge -> core
    // mocks (facade.test.ts), and leaks native-ESM singleton state
    // (Storage.setRuntimeBaseDir) across isolated test files in reused workers.
    server: {
      deps: {
        inline: [/@qwen-code\/qwen-code-core/],
      },
    },
  },
});
