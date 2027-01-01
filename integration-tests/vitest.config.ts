/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'vitest/config';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseTimings } from './case-timings.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const timeoutMinutes = Number(process.env['TB_TIMEOUT_MINUTES'] || '5');
const testTimeoutMs = timeoutMinutes * 60 * 1000;
const isSelfHostedRunner = process.env['RUNNER_ENVIRONMENT'] === 'self-hosted';
const configuredMaxForks = Number(process.env['VITEST_MAX_FORKS']);
const maxForks =
  Number.isInteger(configuredMaxForks) && configuredMaxForks > 0
    ? configuredMaxForks
    : isSelfHostedRunner
      ? 1
      : 4;
const minForks = isSelfHostedRunner ? 1 : Math.min(2, maxForks);
const sandboxMode = process.env['QWEN_SANDBOX']?.toLowerCase().trim();
const isContainerSandbox = sandboxMode === 'docker' || sandboxMode === 'podman';

// Suites that never enter a container sandbox: they either force
// QWEN_SANDBOX='false' / InteractiveSession({ inheritEnv: false }), run pure
// host-process harnesses, or already describe.skipIf under container sandboxes.
// Excluding them here avoids both redundant host-only execution and ~70s of
// serial Vitest module collection on Docker/Podman CI lanes.
//
// Keep honest: this list is hand-maintained and its failure mode is silent — a
// suite that needs the container but matches an entry is removed from the
// Docker/Podman lane and the job still passes. Re-derive it by listing the
// suites that force QWEN_SANDBOX='false' /
// InteractiveSession({ inheritEnv: false }) and diffing them against
// `git ls-files 'integration-tests/**/*.test.ts'`.
const containerSandboxExcludes = isContainerSandbox
  ? [
      '**/interactive/mods-*.test.ts',
      '**/interactive/tui-*.test.ts',
      '**/interactive/statusline-parity.test.ts',
      '**/cli/mods-*.test.ts',
      '**/cli/daemon-invocation-context.test.ts',
      '**/cli/daemon-workflow-background.test.ts',
      '**/cli/daemon-workflow-intent.test.ts',
      '**/cli/daemon-workflow-mode.test.ts',
      '**/cli/external-context-mem0-daemon-*.test.ts',
      '**/cli/qwen-serve-liveness-grace.test.ts',
      '**/cli/qwen-serve-generated-ui-state.test.ts',
      '**/cli/qwen-serve-mod-rows.test.ts',
      '**/cli/qwen-serve-scheduled-task-delete.test.ts',
      '**/cli/qwen-serve-tool-timing.test.ts',
      '**/cli/qwen-serve-baseline.test.ts',
      '**/cli/qwen-serve-conversations-root.test.ts',
      '**/cli/qwen-serve-feedback.test.ts',
      '**/cli/qwen-serve-restart-recovery.test.ts',
      '**/cli/qwen-serve-session-scan-worker.test.ts',
      '**/cli/qwen-serve-standalone-concurrency.test.ts',
      '**/cli/qwen-serve-streaming.test.ts',
      '**/cli/qwen-serve-turn-resources.test.ts',
      '**/cli/qwen-daemon-vs-cli-benchmark.test.ts',
      '**/cli/qwen-daemon-startup-benchmark.test.ts',
      '**/cli/hosted-harness-process.test.ts',
      '**/cli/hosted-latency-baseline.test.ts',
      '**/cli/one-shot-run-end.test.ts',
      '**/cli/update-target-version.test.ts',
    ]
  : [];

export default defineConfig({
  test: {
    testTimeout: testTimeoutMs,
    // Setup hooks spawn the bundled CLI and wait for terminal readiness; the
    // extension installs in cli/mods-claude-332.test.ts and its siblings pass
    // their own 120s inner timeout. Vitest's 10s default therefore kills
    // legitimate setup on a loaded runner, and `retry` covers test bodies only,
    // so a hook timeout fails the whole file with no retry. Give hooks the same
    // wall-clock budget as a test body — no more, so a genuinely hung hook still
    // fails at the ceiling the suite already enforces.
    hookTimeout: testTimeoutMs,
    globalSetup: './globalSetup.ts',
    reporters: ['default', ...caseTimings(process.env['QWEN_E2E_TIMINGS'])],
    include: ['**/*.test.ts'],
    exclude: [
      '**/installed/**',
      '**/terminal-bench/*.test.ts',
      '**/hook-integration/**',
      '**/managed-loop/**',
      '**/qwen-daemon-loadtest*',
      '**/qwen-daemon-first-output-benchmark*',
      '**/node_modules/**',
      ...containerSandboxExcludes,
    ],
    retry: 2,
    fileParallelism: true,
    pool: 'forks',
    poolOptions: {
      forks: {
        // Each ECS host runs several Actions runners. Keep every E2E shard to
        // one child process there by default so concurrent jobs cannot
        // multiply the host load and starve latency-sensitive integration
        // paths. The release integration jobs raise the cap to two forks via
        // the QWEN_RELEASE_INTEGRATION_MAX_FORKS variable (exported as
        // VITEST_MAX_FORKS above).
        minForks,
        maxForks,
      },
    },
    // The worker->main `onTaskUpdate` RPC runs on a 60s budget; under
    // resource pressure a stall longer than that surfaces as an unhandled
    // error and exits an all-green run red (the same failure class the
    // core, cli, and scripts suites hit on the macOS lane). Since #10085
    // the Linux shards run on the shared self-hosted pool instead of
    // ubuntu-hosted VMs and hit the same pressure class there (#10325), so
    // self-hosted runners are exempted as well. Test failures still fail
    // the run; only unhandled errors stop being fatal — github-hosted Linux
    // (the nightly isolated legs) and local Linux runs keep the signal.
    dangerouslyIgnoreUnhandledErrors:
      process.platform !== 'linux' || isSelfHostedRunner,
  },
  resolve: {
    alias: {
      // Use built SDK bundle for e2e tests
      '@qwen-code/sdk/daemon/transports': resolve(
        __dirname,
        '../packages/sdk-typescript/dist/daemon/transports.js',
      ),
      '@qwen-code/sdk/daemon/transcript': resolve(
        __dirname,
        '../packages/sdk-typescript/dist/daemon/transcript.js',
      ),
      '@qwen-code/sdk/daemon': resolve(
        __dirname,
        '../packages/sdk-typescript/dist/daemon/index.js',
      ),
      '@qwen-code/sdk': resolve(
        __dirname,
        '../packages/sdk-typescript/dist/index.mjs',
      ),
      // The serve package's subpaths, as its exports map resolves them, so
      // that a test here can mock a serve module by its package path.
      '@qwen-code/serve': resolve(__dirname, '../packages/serve/dist'),
    },
  },
});
