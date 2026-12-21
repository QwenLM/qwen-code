/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const releaseYaml = parse(
  readFileSync('.github/workflows/release.yml', 'utf8'),
);

// These conditions use only boolean operators and string comparisons,
// whose semantics match JavaScript for the explicit contexts below.
const gateEnabled = (job, needs, github, vars) =>
  new Function(
    'needs',
    'github',
    'vars',
    'always',
    'cancelled',
    `return (${releaseYaml.jobs[job].if.slice(3, -2)});`,
  )(
    needs,
    github,
    vars,
    () => true,
    () => false,
  );

describe('release artifact handoff', () => {
  it.each([
    {
      name: 'unset switch, fresh audio',
      enabled: '',
      build: 'skipped',
      expectedBuild: false,
      expectedPublish: true,
    },
    {
      name: 'enabled, fresh audio',
      expectedBuild: true,
      expectedPublish: true,
    },
    {
      name: 'enabled, reused audio',
      audio: 'skipped',
      artifact: '123',
      expectedBuild: true,
      expectedPublish: true,
    },
    {
      name: 'unset switch, reused audio',
      enabled: '',
      audio: 'skipped',
      artifact: '123',
      build: 'skipped',
      expectedBuild: false,
      expectedPublish: true,
    },
    {
      name: 'missing audio',
      audio: 'skipped',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'failed audio',
      audio: 'failure',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'failed prepare',
      prepare: 'failure',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'failed tests',
      quality: 'failure',
      // build_release runs in parallel with validation once audio prebuilds
      // are ready; publish still blocks on failed tests.
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'explicitly skipped tests',
      quality: 'skipped',
      skip: 'true',
      expectedBuild: true,
      expectedPublish: true,
    },
    {
      name: 'skip tests cannot bypass audio failure',
      audio: 'failure',
      skip: 'true',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'failed macOS native helpers',
      macosHelpers: 'failure',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'skip tests cannot bypass macOS helper signing failure',
      macosHelpers: 'failure',
      skip: 'true',
      expectedBuild: false,
      expectedPublish: false,
    },
    {
      name: 'failed handoff',
      build: 'failure',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'cancelled handoff',
      build: 'cancelled',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'failed renderer upload',
      renderer: 'failure',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'unexpectedly skipped renderer upload',
      renderer: 'skipped',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'legacy ref without a renderer',
      renderer: 'skipped',
      legacy: true,
      expectedBuild: true,
      expectedPublish: true,
    },
    {
      name: 'failed managed runtime build',
      managedRuntime: 'failure',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'skip tests cannot bypass managed runtime build failure',
      managedRuntime: 'failure',
      skip: 'true',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'skipped managed runtime build',
      managedRuntime: 'skipped',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'managed runtime present without artifact id',
      managedRuntimeArtifactId: '',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'managed runtime present without sha256 output',
      managedRuntimeSha256: '',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'managed runtime missing has_runtime output',
      hasManagedRuntime: '',
      managedRuntimeArtifactId: '',
      managedRuntimeSha256: '',
      expectedBuild: true,
      expectedPublish: false,
    },
    {
      name: 'legacy ref without managed runtime',
      hasManagedRuntime: 'false',
      managedRuntimeArtifactId: '',
      managedRuntimeSha256: '',
      expectedBuild: true,
      expectedPublish: true,
    },
    {
      name: 'unexpectedly skipped handoff',
      build: 'skipped',
      expectedBuild: true,
      expectedPublish: false,
    },
  ])('$name gates the build and publisher', (scenario) => {
    const needs = {
      prepare: {
        result: scenario.prepare ?? 'success',
        outputs: { audio_artifact_id: scenario.artifact ?? '' },
      },
      quality: { result: scenario.quality ?? 'success' },
      integration_none: { result: 'success' },
      integration_docker: { result: 'success' },
      audio_capture_prebuilds: { result: scenario.audio ?? 'success' },
      macos_native_helpers: { result: scenario.macosHelpers ?? 'success' },
      build_managed_runtime: {
        result: scenario.managedRuntime ?? 'success',
        outputs: {
          has_runtime:
            scenario.hasManagedRuntime !== undefined
              ? scenario.hasManagedRuntime
              : 'true',
          artifact_id:
            scenario.managedRuntimeArtifactId !== undefined
              ? scenario.managedRuntimeArtifactId
              : '789',
          asset_sha256:
            scenario.managedRuntimeSha256 !== undefined
              ? scenario.managedRuntimeSha256
              : 'a'.repeat(64),
        },
      },
      build_release: {
        result: scenario.build ?? 'success',
        outputs: {
          renderer_id: scenario.build || scenario.legacy ? '' : '456',
        },
      },
      publish_renderer: {
        result: scenario.renderer ?? (scenario.build ? 'skipped' : 'success'),
      },
    };
    const github = {
      repository: 'QwenLM/qwen-code',
      event: { inputs: { force_skip_tests: scenario.skip ?? 'false' } },
    };
    const vars = {
      ECS_RELEASE_HOST_RUNNER_ENABLED: scenario.enabled ?? 'true',
    };
    const enabled = (job) => gateEnabled(job, needs, github, vars);
    expect(enabled('build_release')).toBe(scenario.expectedBuild);
    expect(enabled('publish')).toBe(scenario.expectedPublish);
  });
});

describe('export renderer handoff gate', () => {
  it.each([
    { name: 'eligible handoff', expected: true },
    { name: 'switch off', enabled: '', expected: false },
    { name: 'dry run', dryRun: 'true', expected: false },
    { name: 'legacy ref without a renderer', rendererId: '', expected: false },
    { name: 'skipped build', build: 'skipped', expected: false },
    {
      name: 'failed managed runtime build',
      managedRuntime: 'failure',
      expected: false,
    },
    { name: 'failed tests', quality: 'failure', expected: false },
    {
      name: 'failed no-sandbox integration',
      integrationNone: 'failure',
      expected: false,
    },
    {
      name: 'failed docker integration',
      integrationDocker: 'failure',
      expected: false,
    },
    {
      name: 'failed tests with force_skip_tests',
      quality: 'failure',
      skip: 'true',
      expected: true,
    },
  ])('$name decides whether the ECS publisher runs', (scenario) => {
    const needs = {
      prepare: {
        result: 'success',
        outputs: { is_dry_run: scenario.dryRun ?? 'false' },
      },
      build_release: {
        result: scenario.build ?? 'success',
        outputs: { renderer_id: scenario.rendererId ?? '456' },
      },
      build_managed_runtime: {
        result: scenario.managedRuntime ?? 'success',
      },
      quality: { result: scenario.quality ?? 'success' },
      integration_none: { result: scenario.integrationNone ?? 'success' },
      integration_docker: { result: scenario.integrationDocker ?? 'success' },
    };
    const github = {
      repository: 'QwenLM/qwen-code',
      event: { inputs: { force_skip_tests: scenario.skip ?? 'false' } },
    };
    const vars = {
      ECS_RELEASE_HOST_RUNNER_ENABLED: scenario.enabled ?? 'true',
    };
    expect(gateEnabled('publish_renderer', needs, github, vars)).toBe(
      scenario.expected,
    );
  });
});
