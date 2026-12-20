/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { standaloneArchiveName } from '../create-standalone-package.js';

const workflow = parse(
  readFileSync(
    new URL(
      '../../.github/workflows/bun-aot-preview-release.yml',
      import.meta.url,
    ),
    'utf8',
  ),
);

describe('bun-aot-preview-release.yml isolation and safety contracts', () => {
  it('is manual-only, defaults to dry_run, offers no public-publish switch, and keeps top-level permissions read-only', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      'dry_run',
      'tag_revision',
    ]);
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.build_and_qualify.permissions).toEqual({
      contents: 'read',
    });
    expect(workflow.jobs.build_and_qualify.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main'",
    );
  });

  it('builds and qualifies the Linux x64 AOT archive before uploading release assets', () => {
    const steps = workflow.jobs.build_and_qualify.steps;
    const pkgStep = steps.find(
      (step) => step.name === 'Package and qualify Linux x64 AOT preview',
    );
    expect(pkgStep).toBeDefined();
    const expectedArchive = standaloneArchiveName('linux-x64', 'bun', true);
    expect(pkgStep.run).toContain(expectedArchive);
    expect(pkgStep.run).toContain(
      'scripts/create-standalone-package.js --runtime bun --bun-aot --target linux-x64',
    );
    expect(pkgStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(pkgStep.run).toContain(
      'scripts/installation/install-bun-aot-preview.sh',
    );
    expect(pkgStep.run).toContain('--rollback');
    expect(pkgStep.run).toContain('installed-acp.mjs');
    expect(pkgStep.run).toContain('--single-process');
  });

  it('creates only isolated non-v draft prereleases with --latest=false when dry_run is false', () => {
    const publish = workflow.jobs.publish;
    expect(publish.needs).toBe('build_and_qualify');
    expect(publish.permissions).toEqual({ contents: 'write' });
    expect(publish.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(publish.if).toContain("github.ref == 'refs/heads/main'");
    expect(publish.if).toContain('inputs.dry_run == false');

    const metaStep = workflow.jobs.build_and_qualify.steps.find(
      (step) => step.id === 'meta',
    );
    expect(metaStep.run).toContain('release_tag="bun-aot-preview-v${version}"');
    // Same reserved-suffix rule the installer applies, so a generated tag has
    // exactly one reading.
    expect(metaStep.run).toContain('-r[0-9]*$');

    const releaseStep = publish.steps.find(
      (step) => step.name === 'Create isolated GitHub draft prerelease',
    );
    expect(releaseStep).toBeDefined();
    expect(releaseStep.run).toContain('bun-aot-preview-v[0-9]*)');
    expect(releaseStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(releaseStep.run).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(releaseStep.run).toContain('--prerelease');
    expect(releaseStep.run).toContain('--latest=false');
    expect(releaseStep.run).toContain('--draft');
    expect(releaseStep.run).not.toContain('RELEASE_DRAFT');
  });

  it('routes build_and_qualify to ECS with hosted fallback while keeping write-privileged publish hosted', () => {
    const buildRunsOn = workflow.jobs.build_and_qualify['runs-on'];
    expect(buildRunsOn).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(buildRunsOn).toContain(
      "vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'",
    );
    expect(buildRunsOn).toContain(
      '["self-hosted", "linux", "x64", "ecs-qwen"]',
    );
    expect(buildRunsOn).toContain('["ubuntu-24.04"]');
    expect(workflow.jobs.publish['runs-on']).toBe('ubuntu-24.04');

    const buildSteps = workflow.jobs.build_and_qualify.steps;
    expect(
      buildSteps.some(
        (step) =>
          step.uses === './.github/actions/self-hosted-node' &&
          step.if === "${{ runner.environment == 'self-hosted' }}",
      ),
    ).toBe(true);
    expect(
      buildSteps.some(
        (step) =>
          step.run?.includes('check-disk-floor.sh') &&
          step.if === "${{ runner.environment == 'self-hosted' }}",
      ),
    ).toBe(true);
    expect(
      buildSteps.some(
        (step) =>
          step.name === 'Clean isolated HOME (self-hosted)' &&
          step.if === "${{ always() && runner.environment == 'self-hosted' }}",
      ),
    ).toBe(true);
  });
});
