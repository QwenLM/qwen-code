/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { runDockerIntegrationScript } from './release-workflow-docker-harness.js';

describe('release docker disk sampling', () => {
  it.skipIf(process.platform !== 'linux').each([
    { failSuite: 'interactive', minimumSamples: 2 },
    { failSuite: 'cli', minimumSamples: 1 },
  ])(
    'streams and saves disk samples when $failSuite fails',
    ({ failSuite, minimumSamples }) => {
      const { result, samples, dockerRoot, runnerTemp } =
        runDockerIntegrationScript({
          imagePresent: true,
          sampleDisk: true,
          suiteFailures: 2,
          failSuite,
        });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        `tests (${failSuite}) failed again after a retry`,
      );
      const lines = result.stdout
        .split('\n')
        .filter((line) => line.startsWith('DFSAMPLE '));
      expect(lines.length).toBeGreaterThanOrEqual(minimumSamples);
      expect(samples.trimEnd().split('\n')).toEqual(lines);
      for (const line of lines) {
        for (const target of [
          `docker[${dockerRoot}]`,
          `tmpdir[${runnerTemp}]`,
        ]) {
          expect(line.split(`${target} `)[1]).toMatch(
            /^space\[[^\]]*%[^\]]*\] inodes\[[^\]]*%/,
          );
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'rediscovers the docker root after a transient lookup failure',
    () => {
      const { result, samples, dockerRoot } = runDockerIntegrationScript({
        runnerEnvironment: 'self-hosted',
        imagePresent: true,
        sampleDisk: true,
        suiteFailures: 2,
        failSuite: 'interactive',
        // Fail only the first lookup: the pre-vitest floor gate absorbs it and
        // leaves docker_root set but empty, which the sampler must not cache.
        extraEnv: { DOCKER_INFO_FAIL_TIMES: '1' },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        '::warning::docker data root floor gate skipped',
      );
      const lines = samples
        .trimEnd()
        .split('\n')
        .filter((line) => line.startsWith('DFSAMPLE '));
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line).toContain(`docker[${dockerRoot}]`);
      }
    },
  );
});
