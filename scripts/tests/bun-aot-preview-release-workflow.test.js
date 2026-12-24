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
  it('is manual-only, defaults to dry_run and opt-in include_arm64, offers no public-publish switch, and keeps top-level permissions read-only', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      'dry_run',
      'tag_revision',
      'include_arm64',
    ]);
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(workflow.on.workflow_dispatch.inputs.include_arm64.default).toBe(
      false,
    );
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.build_and_qualify.permissions).toEqual({
      contents: 'read',
    });
    expect(workflow.jobs.build_and_qualify.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main'",
    );
    expect(workflow.jobs.build_and_qualify_arm64.permissions).toEqual({
      contents: 'read',
    });
    expect(workflow.jobs.build_and_qualify_arm64['runs-on']).toBe(
      'ubuntu-24.04-arm',
    );
    expect(workflow.jobs.build_and_qualify_arm64.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main' && inputs.include_arm64 == true",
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
      'scripts/create-standalone-package.js --runtime bun --bun-aot --aot-pgo --target linux-x64',
    );
    expect(pkgStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(pkgStep.run).toContain(
      'scripts/installation/install-bun-aot-preview.sh',
    );
    expect(pkgStep.run).toContain('--rollback');
    expect(pkgStep.run).toContain('installed-acp.mjs');
    expect(pkgStep.run).toContain('--single-process');
  });

  it('builds and qualifies the Linux arm64 AOT archive on ubuntu-24.04-arm when include_arm64 is enabled', () => {
    const steps = workflow.jobs.build_and_qualify_arm64.steps;
    const pkgStep = steps.find(
      (step) => step.name === 'Package and qualify Linux arm64 AOT preview',
    );
    expect(pkgStep).toBeDefined();
    const expectedArchive = standaloneArchiveName('linux-arm64', 'bun', true);
    expect(pkgStep.run).toContain('@oven/bun-linux-aarch64@1.5.0');
    expect(pkgStep.run).toContain(expectedArchive);
    expect(pkgStep.run).toContain(
      'scripts/create-standalone-package.js --runtime bun --bun-aot --aot-pgo --target linux-arm64',
    );
    expect(pkgStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(pkgStep.run).toContain(
      'scripts/installation/install-bun-aot-preview.sh',
    );
    expect(pkgStep.run).toContain('--target linux-arm64');
    expect(pkgStep.run).toContain('--rollback');
    expect(pkgStep.run).toContain('installed-acp.mjs');
    expect(pkgStep.run).toContain('--single-process');
    const uploadStep = steps.at(-1);
    expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@/);
    expect(uploadStep.with.name).toBe('qwen-code-linux-arm64-bun-aot-preview');
  });

  it('creates only isolated non-v draft prereleases with --latest=false when dry_run is false', () => {
    const publish = workflow.jobs.publish;
    expect(publish.needs).toEqual([
      'build_and_qualify',
      'build_and_qualify_arm64',
    ]);
    expect(publish.permissions).toEqual({ contents: 'write' });
    expect(publish.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(publish.if).toContain("github.ref == 'refs/heads/main'");
    expect(publish.if).toContain('inputs.dry_run == false');
    expect(publish.if).toContain("needs.build_and_qualify.result == 'success'");
    expect(publish.if).toContain(
      "(inputs.include_arm64 != true || needs.build_and_qualify_arm64.result == 'success')",
    );

    const arm64Download = publish.steps.find(
      (step) => step.with?.name === 'qwen-code-linux-arm64-bun-aot-preview',
    );
    expect(arm64Download).toBeDefined();
    expect(arm64Download.if).toBe('inputs.include_arm64 == true');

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
    expect(releaseStep.env.INCLUDE_ARM64).toBe('${{ inputs.include_arm64 }}');
    expect(releaseStep.run).toContain('bun-aot-preview-v[0-9]*)');
    expect(releaseStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(releaseStep.run).toContain(
      'asset_files+=(qwen-code-linux-arm64-bun-aot-preview.tar.gz)',
    );
    expect(releaseStep.run).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(releaseStep.run).toContain('--prerelease');
    expect(releaseStep.run).toContain('--latest=false');
    expect(releaseStep.run).toContain('--draft');
    expect(releaseStep.run).not.toContain('RELEASE_DRAFT');
  });
});
