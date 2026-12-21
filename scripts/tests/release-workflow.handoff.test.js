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
const gateEnabled = (job, needs, github) =>
  new Function(
    'needs',
    'github',
    'always',
    'cancelled',
    `return (${releaseYaml.jobs[job].if.slice(3, -2)});`,
  )(
    needs,
    github,
    () => true,
    () => false,
  );

describe('release publish gate', () => {
  it.each([
    {
      name: 'fresh audio',
      expectedPublish: true,
    },
    {
      name: 'reused audio',
      audio: 'skipped',
      artifact: '123',
      expectedPublish: true,
    },
    {
      name: 'missing audio',
      audio: 'skipped',
      expectedPublish: false,
    },
    {
      name: 'failed audio',
      audio: 'failure',
      expectedPublish: false,
    },
    {
      name: 'failed prepare',
      prepare: 'failure',
      expectedPublish: false,
    },
    {
      name: 'failed tests',
      quality: 'failure',
      expectedPublish: false,
    },
    {
      name: 'explicitly skipped tests',
      quality: 'skipped',
      skip: 'true',
      expectedPublish: true,
    },
    {
      name: 'skip tests cannot bypass audio failure',
      audio: 'failure',
      skip: 'true',
      expectedPublish: false,
    },
    {
      name: 'failed macOS native helpers',
      macosHelpers: 'failure',
      expectedPublish: false,
    },
    {
      name: 'skip tests cannot bypass macOS helper signing failure',
      macosHelpers: 'failure',
      skip: 'true',
      expectedPublish: false,
    },
  ])('$name gates the publisher', (scenario) => {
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
    };
    const github = {
      repository: 'QwenLM/qwen-code',
      event: { inputs: { force_skip_tests: scenario.skip ?? 'false' } },
    };
    expect(gateEnabled('publish', needs, github)).toBe(
      scenario.expectedPublish,
    );
  });
});
