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
  it('is manual-only, defaults to dry_run and opt-in arm64/darwin lanes, offers no public-publish switch, and keeps top-level permissions read-only', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      'dry_run',
      'tag_revision',
      'include_arm64',
      'include_darwin_arm64',
    ]);
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(workflow.on.workflow_dispatch.inputs.include_arm64.default).toBe(
      false,
    );
    expect(
      workflow.on.workflow_dispatch.inputs.include_darwin_arm64.default,
    ).toBe(false);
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
    expect(workflow.jobs.build_and_qualify_darwin_arm64.permissions).toEqual({
      contents: 'read',
    });
    expect(workflow.jobs.build_and_qualify_darwin_arm64['runs-on']).toBe(
      'macos-15',
    );
    expect(workflow.jobs.build_and_qualify_darwin_arm64.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main' && inputs.include_darwin_arm64 == true",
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

  it('builds, signs/notarizes, and qualifies macOS arm64 on macos-15 when include_darwin_arm64 is enabled', () => {
    const steps = workflow.jobs.build_and_qualify_darwin_arm64.steps;
    const pkgStep = steps.find(
      (step) => step.name === 'Package macOS arm64 AOT preview',
    );
    const dryRunSignStep = steps.find(
      (step) => step.name === 'Sign macOS arm64 AOT preview (ad-hoc dry run)',
    );
    const signStep = steps.find(
      (step) => step.name === 'Sign and notarize macOS arm64 AOT preview',
    );
    const qualifyStep = steps.find(
      (step) => step.name === 'Qualify signed macOS arm64 AOT preview',
    );
    expect(pkgStep).toBeDefined();
    expect(dryRunSignStep).toBeDefined();
    expect(signStep).toBeDefined();
    expect(qualifyStep).toBeDefined();

    const expectedArchive = standaloneArchiveName('darwin-arm64', 'bun', true);
    expect(pkgStep.run).toContain('@oven/bun-darwin-aarch64@1.5.0');
    expect(pkgStep.run).toContain(
      'scripts/create-standalone-package.js --runtime bun --bun-aot --target darwin-arm64',
    );

    expect(dryRunSignStep.if).toBe('inputs.dry_run != false');
    expect(dryRunSignStep.run).toContain(
      '.github/scripts/sign-bun-aot-macos.sh',
    );
    expect(dryRunSignStep.run).toContain(expectedArchive);
    expect(dryRunSignStep.run).toContain('--mode adhoc');
    expect(dryRunSignStep.env).toBeUndefined();
    expect(JSON.stringify(dryRunSignStep)).not.toContain('secrets.');

    expect(signStep.if).toBe('inputs.dry_run == false');
    expect(signStep.run).toContain('.github/scripts/sign-bun-aot-macos.sh');
    expect(signStep.run).toContain(expectedArchive);
    expect(signStep.run).toContain('--mode release');
    for (const secret of [
      'MAC_CSC_LINK',
      'MAC_CSC_KEY_PASSWORD',
      'APPLE_TEAM_ID',
      'APPLE_NOTARY_ISSUER_ID',
      'APPLE_NOTARY_KEY_ID',
      'APPLE_NOTARY_API_KEY_P8_BASE64',
    ]) {
      expect(signStep.env[secret]).toBe(`\${{ secrets.${secret} }}`);
    }

    expect(qualifyStep.run).toContain('shasum -a 256 --check SHA256SUMS');
    expect(qualifyStep.run).toContain(expectedArchive);
    expect(qualifyStep.run).toContain(
      'scripts/installation/install-bun-aot-preview.sh',
    );
    expect(qualifyStep.run).toContain('--target darwin-arm64');
    expect(qualifyStep.run).toContain('--rollback');
    expect(qualifyStep.run).toContain('installed-acp.mjs');
    expect(qualifyStep.run).toContain('--single-process');

    const uploadStep = steps.at(-1);
    expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@/);
    expect(uploadStep.with.name).toBe('qwen-code-darwin-arm64-bun-aot-preview');

    const signScript = readFileSync(
      new URL('../../.github/scripts/sign-bun-aot-macos.sh', import.meta.url),
      'utf8',
    );
    expect(signScript).toContain('--options runtime');
    expect(signScript).toContain('--timestamp');
    expect(signScript).toContain('xcrun notarytool submit');
    expect(signScript).toContain('Authority=Developer ID Application:');
    expect(signScript).toContain('TeamIdentifier=${APPLE_TEAM_ID}');
    expect(signScript).toContain('COPYFILE_DISABLE=1');

    const entitlements = readFileSync(
      new URL(
        '../../.github/scripts/bun-aot-macos-entitlements.plist',
        import.meta.url,
      ),
      'utf8',
    );
    expect(entitlements).toContain('com.apple.security.cs.allow-jit');
    expect(entitlements).toContain(
      'com.apple.security.cs.allow-unsigned-executable-memory',
    );
    expect(entitlements).toContain(
      'com.apple.security.cs.disable-library-validation',
    );
  });

  it('creates only isolated non-v draft prereleases with --latest=false when dry_run is false', () => {
    const publish = workflow.jobs.publish;
    expect(publish.needs).toEqual([
      'build_and_qualify',
      'build_and_qualify_arm64',
      'build_and_qualify_darwin_arm64',
    ]);
    expect(publish.permissions).toEqual({ contents: 'write' });
    expect(publish.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(publish.if).toContain("github.ref == 'refs/heads/main'");
    expect(publish.if).toContain('inputs.dry_run == false');
    expect(publish.if).toContain("needs.build_and_qualify.result == 'success'");
    expect(publish.if).toContain(
      "(inputs.include_arm64 != true || needs.build_and_qualify_arm64.result == 'success')",
    );
    expect(publish.if).toContain(
      "(inputs.include_darwin_arm64 != true || needs.build_and_qualify_darwin_arm64.result == 'success')",
    );

    const arm64Download = publish.steps.find(
      (step) => step.with?.name === 'qwen-code-linux-arm64-bun-aot-preview',
    );
    expect(arm64Download).toBeDefined();
    expect(arm64Download.if).toBe('inputs.include_arm64 == true');

    const darwinDownload = publish.steps.find(
      (step) => step.with?.name === 'qwen-code-darwin-arm64-bun-aot-preview',
    );
    expect(darwinDownload).toBeDefined();
    expect(darwinDownload.if).toBe('inputs.include_darwin_arm64 == true');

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
    expect(releaseStep.env.INCLUDE_DARWIN_ARM64).toBe(
      '${{ inputs.include_darwin_arm64 }}',
    );
    expect(releaseStep.run).toContain('bun-aot-preview-v[0-9]*)');
    expect(releaseStep.run).toContain('sha256sum --check --strict SHA256SUMS');
    expect(releaseStep.run).toContain(
      'asset_files+=(qwen-code-linux-arm64-bun-aot-preview.tar.gz)',
    );
    expect(releaseStep.run).toContain(
      'asset_files+=(qwen-code-darwin-arm64-bun-aot-preview.tar.gz)',
    );
    // The installer refuses an archive that the release SHA256SUMS does not
    // list, so this merge is what makes the attached darwin asset installable.
    expect(releaseStep.run).toContain(
      'cat SHA256SUMS "$RUNNER_TEMP/release-assets-darwin-arm64/SHA256SUMS"',
    );
    expect(releaseStep.run).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(releaseStep.run).toContain('--prerelease');
    expect(releaseStep.run).toContain('--latest=false');
    expect(releaseStep.run).toContain('--draft');
    expect(releaseStep.run).not.toContain('RELEASE_DRAFT');
  });
});
