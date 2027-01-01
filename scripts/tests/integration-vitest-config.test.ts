/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const savedRunnerEnvironment = process.env['RUNNER_ENVIRONMENT'];
const savedMaxForks = process.env['VITEST_MAX_FORKS'];
const savedTimeoutMinutes = process.env['TB_TIMEOUT_MINUTES'];

function restoreEnv(name: string, saved: string | undefined) {
  if (saved === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = saved;
  }
}

afterEach(() => {
  restoreEnv('RUNNER_ENVIRONMENT', savedRunnerEnvironment);
  restoreEnv('VITEST_MAX_FORKS', savedMaxForks);
  restoreEnv('TB_TIMEOUT_MINUTES', savedTimeoutMinutes);
  vi.resetModules();
});

// The settings read RUNNER_ENVIRONMENT and VITEST_MAX_FORKS at config import
// time, so each case re-imports the config under controlled values instead of
// trusting the ambient ones. The unit lanes export VITEST_MAX_FORKS (a
// positive cap even when the caller sets none), so the default-fork pins
// clear it rather than inheriting an override.
async function configFor(
  runnerEnvironment: string | undefined,
  maxForks?: string,
  timeoutMinutes?: string,
) {
  vi.resetModules();
  restoreEnv('RUNNER_ENVIRONMENT', runnerEnvironment);
  restoreEnv('VITEST_MAX_FORKS', maxForks);
  restoreEnv('TB_TIMEOUT_MINUTES', timeoutMinutes);
  const { default: config } = await import(
    '../../integration-tests/vitest.config.js'
  );
  return config;
}

describe('integration Vitest config', () => {
  it('serializes test files on shared self-hosted runners', async () => {
    const config = await configFor('self-hosted');
    expect(config.test?.pool).toBe('forks');
    expect(config.test?.poolOptions?.forks).toEqual({
      minForks: 1,
      maxForks: 1,
    });
    expect(config.test?.poolOptions?.threads).toBeUndefined();
  });

  it('keeps the existing fork limits outside the shared pool', async () => {
    for (const environment of ['github-hosted', undefined]) {
      const config = await configFor(environment);
      expect(config.test?.poolOptions?.forks).toEqual({
        minForks: 2,
        maxForks: 4,
      });
    }
  });

  it('caps forks at the ambient VITEST_MAX_FORKS override', async () => {
    // Deleting the VITEST_MAX_FORKS read in the config must turn this red:
    // without it the self-hosted default of {1,1} replaces {1,2}.
    const config = await configFor('self-hosted', '2');
    expect(config.test?.poolOptions?.forks).toEqual({
      minForks: 1,
      maxForks: 2,
    });
  });

  it('keeps minForks below a one-fork hosted override', async () => {
    // Replacing the Math.min(2, maxForks) clamp with a constant 2 must turn
    // this red: the ubuntu-latest fallback re-runs the excluded serve suites
    // with VITEST_MAX_FORKS=1, where minForks would otherwise exceed maxForks.
    const config = await configFor('github-hosted', '1');
    expect(config.test?.poolOptions?.forks).toEqual({
      minForks: 1,
      maxForks: 1,
    });
  });

  describe('setup-hook budget', () => {
    // Setup hooks install extensions with their own 120s inner timeout
    // (cli/mods-claude-332.test.ts) and wait for terminal readiness. Vitest's
    // 10s default killed that legitimate setup on a loaded macOS runner
    // (interactive/mods-band-claude-332.test.ts), and `retry` covers test bodies
    // only, so the whole file failed with no retry.
    it('gives setup hooks the same budget as a test body', async () => {
      const config = await configFor('github-hosted', undefined, '5');
      expect(config.test?.testTimeout).toBe(300_000);
      expect(config.test?.hookTimeout).toBe(300_000);
    });

    it('scales the hook budget with TB_TIMEOUT_MINUTES', async () => {
      // A hardcoded hookTimeout must turn this red: the knob that prices test
      // bodies has to price hooks too, or a raised suite budget still kills
      // setup at the old ceiling.
      const config = await configFor('github-hosted', undefined, '2');
      expect(config.test?.testTimeout).toBe(120_000);
      expect(config.test?.hookTimeout).toBe(120_000);
    });

    it('covers the largest inner setup budget in the suite', async () => {
      // Lowering the hook budget below the 120s execFileSync timeout that
      // setup hooks already pass must turn this red.
      const config = await configFor('github-hosted');
      expect(config.test?.hookTimeout).toBeGreaterThanOrEqual(120_000);
    });
  });

  describe('unhandled-error exemption', () => {
    it('exempts self-hosted pool runners on every platform', async () => {
      // Dropping the self-hosted clause makes the shared pool's pressure
      // flakes exit all-green E2E runs red again (#10325).
      const config = await configFor('self-hosted');
      expect(config.test?.dangerouslyIgnoreUnhandledErrors).toBe(true);
    });

    it('keeps unhandled errors fatal on github-hosted Linux and local runs', async () => {
      // toBe, not toBeFalsy: a deleted flag is `undefined` and must fail
      // this pin on every platform, including Linux where the value is false.
      for (const environment of ['github-hosted', undefined]) {
        const config = await configFor(environment);
        expect(config.test?.dangerouslyIgnoreUnhandledErrors).toBe(
          process.platform !== 'linux',
        );
      }
    });
  });
});
