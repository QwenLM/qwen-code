/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  createManifest,
  verifyManifests,
  verifyRuntime,
} from '../../.github/scripts/desktop-artifact-manifest.mjs';

const desktopReleaseRaw = readFileSync(
  '.github/workflows/desktop-release.yml',
  'utf8',
);
const desktopRelease = parse(desktopReleaseRaw);
const syncDesktopRaw = readFileSync(
  '.github/workflows/sync-desktop-to-oss.yml',
  'utf8',
);
const syncDesktop = parse(syncDesktopRaw);

const SIGNING_SECRETS = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
  'TAURI_SIGNING_RPM_KEY',
  'TAURI_SIGNING_RPM_KEY_PASSPHRASE',
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'MAC_CSC_LINK',
  'MAC_CSC_KEY_PASSWORD',
  'APPLE_KEYCHAIN_PASSWORD',
  'APPLE_API_ISSUER',
  'APPLE_API_KEY',
  'APPLE_API_KEY_P8',
  'APPLE_NOTARY_ISSUER_ID',
  'APPLE_NOTARY_KEY_ID',
  'APPLE_NOTARY_API_KEY_P8_BASE64',
  'WINDOWS_CERTIFICATE',
  'WINDOWS_CERTIFICATE_PASSWORD',
  'WIN_CSC_LINK',
  'WIN_CSC_KEY_PASSWORD',
];

const EXPECTED_PACKAGE_TARGETS = [
  'macos-arm64',
  'macos-x64',
  'windows-x64',
  'linux-x64',
  'linux-arm64',
  'linux-x64-rpm-fedora44',
  'linux-x64-rpm-rhel10',
];

const SAMPLE_SHA = '0123456789abcdef0123456789abcdef01234567';
const SAMPLE_VERSION = '1.2.3';
const SAMPLE_TAG = 'desktop-v1.2.3';

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

describe('desktop-release.yml credential isolation', () => {
  it('keeps signing secrets and production-release completely out of read-only and dry-run jobs', () => {
    for (const jobName of [
      'prepare',
      'desktop_shell',
      'build_runtime',
      'build_dry_run',
      'verify_manifest',
      'verify_rpm_install',
    ]) {
      const job = desktopRelease.jobs[jobName];
      expect(job, `missing job ${jobName}`).toBeDefined();
      expect(
        job.environment,
        `${jobName} must not enter an environment`,
      ).toBeUndefined();
      const serialized = JSON.stringify(job);
      for (const secret of SIGNING_SECRETS) {
        expect(
          serialized,
          `${jobName} must not reference ${secret}`,
        ).not.toContain(secret);
      }
      if (jobName !== 'prepare' && jobName !== 'verify_manifest') {
        expect(job.permissions).toEqual({ contents: 'read' });
      }
    }

    const dryRunBuildStep = desktopRelease.jobs.build_dry_run.steps.find(
      (step) => step.name === 'Build desktop installers',
    );
    expect(dryRunBuildStep.run).toContain('--no-sign');
    expect(desktopRelease.jobs.build_dry_run.if).toContain(
      "github.event_name != 'release' && inputs.dry_run != false",
    );
  });

  it('isolates untrusted runtime builds, unit tests, and packaged smoke tests from production-release signing', () => {
    const signJob = desktopRelease.jobs.build;
    expect(signJob.environment).toEqual({
      name: 'production-release',
      deployment: false,
    });
    expect(signJob.permissions).toEqual({ contents: 'read' });
    expect(signJob.needs).toEqual([
      'prepare',
      'desktop_shell',
      'build_runtime',
    ]);
    expect(signJob.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(signJob.if).toContain(
      "github.event_name == 'release' || inputs.dry_run == false",
    );

    const stepNames = signJob.steps.map((step) => step.name ?? step.uses ?? '');
    const signSerialized = JSON.stringify(signJob);
    expect(signSerialized).not.toContain('pnpm install');
    expect(signSerialized).not.toContain('build:runtime');
    expect(signSerialized).not.toContain('npm test');
    expect(signSerialized).not.toContain('test:release');
    expect(signSerialized).not.toContain('smoke:runtime');
    expect(signSerialized).not.toContain('qwen-code-source');

    const installDeps = signJob.steps.find(
      (step) => step.name === 'Install desktop dependencies',
    );
    expect(installDeps.run).toBe('npm ci --ignore-scripts');

    const verifyUnpackIdx = stepNames.indexOf(
      'Verify and unpack desktop runtime',
    );
    const compileRpmIdx = stepNames.indexOf(
      'Compile the RPM application without signing credentials',
    );
    const importMacIdx = stepNames.indexOf('Import macOS certificate');
    const buildIdx = stepNames.indexOf('Build desktop installers');
    const notarizeDmgIdx = stepNames.indexOf(
      'Notarize, staple, and verify macOS DMG',
    );
    const verifyWinIdx = stepNames.indexOf('Verify Windows signature');
    const scrubMacIdx = stepNames.indexOf('Scrub macOS signing credentials');
    const scrubWinIdx = stepNames.indexOf('Scrub Windows signing credentials');
    const firstSmokeIdx = stepNames.indexOf('Smoke packaged application');
    const writeManifestIdx = stepNames.indexOf(
      'Write artifact digest manifest',
    );

    expect(verifyUnpackIdx).toBeGreaterThan(-1);
    expect(compileRpmIdx).toBeGreaterThan(verifyUnpackIdx);
    expect(importMacIdx).toBeGreaterThan(compileRpmIdx);
    expect(buildIdx).toBeGreaterThan(importMacIdx);
    expect(notarizeDmgIdx).toBeGreaterThan(buildIdx);
    expect(verifyWinIdx).toBeGreaterThan(notarizeDmgIdx);
    expect(scrubMacIdx).toBeGreaterThan(verifyWinIdx);
    expect(scrubWinIdx).toBeGreaterThan(scrubMacIdx);
    expect(firstSmokeIdx).toBeGreaterThan(scrubWinIdx);
    expect(writeManifestIdx).toBeGreaterThan(firstSmokeIdx);

    const scrubMac = signJob.steps[scrubMacIdx];
    const scrubWin = signJob.steps[scrubWinIdx];
    expect(scrubMac.if).toContain('always()');
    expect(scrubMac.run).toContain('security delete-keychain');
    expect(scrubMac.run).toContain('AuthKey_*.p8');
    expect(scrubWin.if).toContain('always()');
    expect(scrubWin.run).toContain('Cert:\\CurrentUser\\My');
    expect(scrubWin.run).toContain('qwen-code-desktop.pfx');

    const importMac = signJob.steps[importMacIdx];
    expect(importMac.run).toContain('trap \'rm -f "$certificate"\' EXIT');
    const importWin = signJob.steps.find(
      (step) => step.name === 'Import Windows certificate',
    );
    expect(importWin.run).toContain('finally');
    expect(importWin.run).toContain('Remove-Item -Force');
  });

  it('keeps runtime and digest manifest artifact names disjoint from desktop-* installer glob', () => {
    const runtimeUpload = desktopRelease.jobs.build_runtime.steps.find((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(runtimeUpload.with.name).toBe(
      'qwen-desktop-runtime-${{ matrix.runtime_target }}',
    );
    expect(runtimeUpload.with.name.startsWith('desktop-')).toBe(false);

    const signUploads = desktopRelease.jobs.build.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(signUploads.map((step) => step.with.name)).toEqual([
      'verified-updates-${{ matrix.artifact_suffix }}',
      'desktop-${{ matrix.artifact_suffix }}',
      'qwen-desktop-manifest-${{ matrix.artifact_suffix }}',
    ]);
  });

  it('enables include-hidden-files whenever an upload-artifact path traverses a dot-prefixed segment', () => {
    const uploadSteps = Object.entries(desktopRelease.jobs).flatMap(
      ([jobName, job]) =>
        (job.steps ?? [])
          .filter((step) => step.uses?.startsWith('actions/upload-artifact@'))
          .map((step) => ({ jobName, step })),
    );
    expect(uploadSteps.length).toBeGreaterThan(0);

    for (const { jobName, step } of uploadSteps) {
      const paths = String(step.with?.path ?? '')
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      const hasHiddenSegment = paths.some((uploadPath) =>
        uploadPath
          .split(/[/\\]/u)
          .some(
            (segment) =>
              segment.startsWith('.') && segment !== '.' && segment !== '..',
          ),
      );
      if (hasHiddenSegment) {
        expect(
          step.with?.['include-hidden-files'],
          `${jobName} upload ${step.with?.name} (${paths.join(', ')}) must set include-hidden-files: true`,
        ).toBe(true);
      }
    }

    const packStep = desktopRelease.jobs.build_runtime.steps.find(
      (step) => step.name === 'Pack and checksum desktop runtime',
    );
    const runtimeUpload = desktopRelease.jobs.build_runtime.steps.find((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(packStep?.run).toContain(
      `mkdir -p ${runtimeUpload.with.path}/assets ${runtimeUpload.with.path}/manifests`,
    );
  });

  it('verifies all seven target manifests fail-closed in publish without checking out candidate code', () => {
    const publish = desktopRelease.jobs.publish;
    expect(publish.environment).toEqual({ name: 'production-release' });
    expect(publish.permissions).toEqual({ contents: 'write' });

    const checkouts = publish.steps.filter((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].with.ref).toBe('${{ github.workflow_sha }}');
    expect(checkouts[0].with['persist-credentials']).toBe(false);
    expect(checkouts[0].with['sparse-checkout']).toBe('/.github/scripts');

    const verifyStep = publish.steps.find(
      (step) => step.name === 'Verify signed desktop artifacts',
    );
    expect(verifyStep).toBeDefined();
    expect(verifyStep.run).toContain('desktop-artifact-manifest.mjs verify');
    expect(verifyStep.run).toContain(EXPECTED_PACKAGE_TARGETS.join(','));
    expect(verifyStep.env.RELEASE_SHA).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );

    const stepNames = publish.steps.map((step) => step.name ?? '');
    expect(stepNames.indexOf('Verify signed desktop artifacts')).toBeLessThan(
      stepNames.indexOf('Generate checksums and updater manifest'),
    );
    expect(
      stepNames.indexOf('Generate checksums and updater manifest'),
    ).toBeLessThan(stepNames.indexOf('Create GitHub release'));

    const createRelease = publish.steps.find(
      (step) => step.name === 'Create GitHub release',
    );
    expect(createRelease.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(createRelease.env.GH_REPO).toBe('${{ github.repository }}');
    expect(createRelease.env.RELEASE_SHA).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );
    expect(createRelease.run).toContain('--target "$RELEASE_SHA"');
    expect(createRelease.run).toContain('GH_CONFIG_DIR');

    const updateFeed = publish.steps.find(
      (step) => step.name === 'Update stable updater feed',
    );
    expect(updateFeed.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(updateFeed.env.GH_REPO).toBe('${{ github.repository }}');
    expect(updateFeed.run).toContain('GH_CONFIG_DIR');
  });

  it('verifies artifact digest manifests in sync-desktop-to-oss.yml before OIDC auth', () => {
    const syncJob = syncDesktop.jobs.sync;
    const checkout = syncJob.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout.with.ref).toBe('${{ github.workflow_sha }}');
    expect(checkout.with['persist-credentials']).toBe(false);
    expect(checkout.with['sparse-checkout']).toContain('/.github/scripts');
    expect(checkout.with['sparse-checkout']).toContain(
      '/scripts/upload-aliyun-oss-assets.js',
    );
    expect(checkout.with['sparse-checkout']).toContain(
      '/scripts/release-script-utils.js',
    );
    expect(checkout.with['sparse-checkout']).toContain('/package.json');

    const stepNames = syncJob.steps.map((step) => step.name ?? '');
    const verifyIdx = stepNames.indexOf('Verify artifact digest manifests');
    const prepareIdx = stepNames.indexOf('Verify and prepare mirror assets');
    const oidcIdx = stepNames.indexOf('Authenticate to Aliyun via OIDC');
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(verifyIdx).toBeLessThan(prepareIdx);
    expect(prepareIdx).toBeLessThan(oidcIdx);

    const verifyStep = syncJob.steps[verifyIdx];
    expect(verifyStep.run).toContain('desktop-artifact-manifest.mjs verify');
    expect(verifyStep.run).toContain(EXPECTED_PACKAGE_TARGETS.join(','));
    expect(desktopRelease.jobs['sync-oss'].with.expected_sha).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );
  });
});

describe('desktop-artifact-manifest.mjs fail-closed verification', () => {
  function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-manifest-test-'));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('creates and verifies multi-target manifests, allows identical shared RPM key files, and fails closed on conflicts or tampering', () => {
    withTempDir((root) => {
      const assetsDir = join(root, 'assets');
      const manifestsDir = join(root, 'manifests');
      const leg1Dir = join(root, 'leg-fedora');
      const leg2Dir = join(root, 'leg-rhel');
      mkdirSync(assetsDir);
      mkdirSync(manifestsDir);
      mkdirSync(leg1Dir);
      mkdirSync(leg2Dir);

      writeFileSync(join(leg1Dir, 'desktop-fedora44.rpm'), 'fedora-rpm');
      writeFileSync(join(leg1Dir, 'RPM-GPG-KEY-Qwen-Code'), 'same-pgp-key');
      writeFileSync(join(leg2Dir, 'desktop-rhel10.rpm'), 'rhel-rpm');
      writeFileSync(join(leg2Dir, 'RPM-GPG-KEY-Qwen-Code'), 'same-pgp-key');

      createManifest({
        dir: leg1Dir,
        outDir: manifestsDir,
        target: 'linux-x64-rpm-fedora44',
        sha: SAMPLE_SHA,
        version: SAMPLE_VERSION,
        tag: SAMPLE_TAG,
      });
      createManifest({
        dir: leg2Dir,
        outDir: manifestsDir,
        target: 'linux-x64-rpm-rhel10',
        sha: SAMPLE_SHA,
        version: SAMPLE_VERSION,
        tag: SAMPLE_TAG,
      });

      writeFileSync(join(assetsDir, 'desktop-fedora44.rpm'), 'fedora-rpm');
      writeFileSync(join(assetsDir, 'desktop-rhel10.rpm'), 'rhel-rpm');
      writeFileSync(join(assetsDir, 'RPM-GPG-KEY-Qwen-Code'), 'same-pgp-key');

      // Identical shared RPM-GPG-KEY-Qwen-Code across both RPM legs succeeds
      expect(
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toEqual({ fileCount: 3, targetCount: 2, sha: SAMPLE_SHA });

      // Wrong commit SHA fails closed
      expect(() =>
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
          sha: 'f'.repeat(40),
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toThrow(/commit SHA mismatch/i);

      // Missing target fails closed
      expect(() =>
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: [
            'linux-x64-rpm-fedora44',
            'linux-x64-rpm-rhel10',
            'windows-x64',
          ],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toThrow(/Missing expected manifest file/);

      // Unexpected extra asset fails closed
      writeFileSync(join(assetsDir, 'injected.exe'), 'evil');
      expect(() =>
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toThrow(/Unexpected unverified file/);
      rmSync(join(assetsDir, 'injected.exe'));

      // Symlink asset fails closed
      if (process.platform !== 'win32') {
        symlinkSync(
          join(leg1Dir, 'desktop-fedora44.rpm'),
          join(assetsDir, 'link.rpm'),
        );
        expect(() =>
          verifyManifests({
            assetsDir,
            manifestsDir,
            expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
            sha: SAMPLE_SHA,
            version: SAMPLE_VERSION,
            tag: SAMPLE_TAG,
          }),
        ).toThrow(/must be a regular file/);
        rmSync(join(assetsDir, 'link.rpm'));
      }

      // Tampered content (same byte length to test digest check, not only size)
      writeFileSync(join(assetsDir, 'desktop-fedora44.rpm'), 'FEDORA-RPM');
      expect(() =>
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toThrow(/Asset SHA-256 mismatch/);
      writeFileSync(join(assetsDir, 'desktop-fedora44.rpm'), 'fedora-rpm');

      // Conflicting shared file digest across targets fails closed
      writeFileSync(join(leg2Dir, 'RPM-GPG-KEY-Qwen-Code'), 'different-key');
      createManifest({
        dir: leg2Dir,
        outDir: manifestsDir,
        target: 'linux-x64-rpm-rhel10',
        sha: SAMPLE_SHA,
        version: SAMPLE_VERSION,
        tag: SAMPLE_TAG,
      });
      expect(() =>
        verifyManifests({
          assetsDir,
          manifestsDir,
          expectedTargets: ['linux-x64-rpm-fedora44', 'linux-x64-rpm-rhel10'],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        }),
      ).toThrow(/Conflicting asset digest across targets/);
    });
  });

  it('verifies packed and unpacked desktop runtimes via tar and rejects tampering or symlinks', () => {
    withTempDir((root) => {
      const runtimeParent = join(root, 'packages', 'desktop', 'runtime');
      const runtimeDir = join(runtimeParent, 'qwen-code');
      mkdirSync(join(runtimeDir, 'lib'), { recursive: true });

      const cliBody = 'console.log("ok");\n';
      const manifestBody = `${JSON.stringify(
        {
          name: '@qwen-code/qwen-code',
          desktopVersion: SAMPLE_VERSION,
          qwenCodeCommit: SAMPLE_SHA,
          target: 'linux-x64',
        },
        null,
        2,
      )}\n`;
      writeFileSync(join(runtimeDir, 'lib', 'cli.js'), cliBody);
      writeFileSync(join(runtimeDir, 'manifest.json'), manifestBody);
      writeFileSync(
        join(runtimeDir, 'checksums.json'),
        `${JSON.stringify(
          {
            'lib/cli.js': sha256(cliBody),
            'manifest.json': sha256(manifestBody),
          },
          null,
          2,
        )}\n`,
      );

      expect(
        verifyRuntime({
          runtimeDir,
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          target: 'linux-x64',
        }),
      ).toEqual({ fileCount: 2 });

      if (process.platform !== 'win32') {
        const uploadAssets = join(root, 'upload', 'assets');
        const uploadManifests = join(root, 'upload', 'manifests');
        mkdirSync(uploadAssets, { recursive: true });
        execFileSync(
          'tar',
          [
            '-czf',
            'upload/assets/desktop-runtime-linux-x64.tar.gz',
            '-C',
            'packages/desktop/runtime',
            'qwen-code',
          ],
          { cwd: root, env: { ...process.env, COPYFILE_DISABLE: '1' } },
        );
        createManifest({
          dir: uploadAssets,
          outDir: uploadManifests,
          target: 'linux-x64',
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        });
        verifyManifests({
          assetsDir: uploadAssets,
          manifestsDir: uploadManifests,
          expectedTargets: ['linux-x64'],
          sha: SAMPLE_SHA,
          version: SAMPLE_VERSION,
          tag: SAMPLE_TAG,
        });

        const unpackedParent = join(root, 'unpacked');
        mkdirSync(unpackedParent);
        execFileSync(
          'tar',
          [
            '-xzf',
            'upload/assets/desktop-runtime-linux-x64.tar.gz',
            '-C',
            'unpacked',
          ],
          { cwd: root },
        );
        const unpackedRuntime = join(unpackedParent, 'qwen-code');
        expect(
          verifyRuntime({
            runtimeDir: unpackedRuntime,
            sha: SAMPLE_SHA,
            version: SAMPLE_VERSION,
            target: 'linux-x64',
          }),
        ).toEqual({ fileCount: 2 });

        writeFileSync(join(unpackedRuntime, 'lib', 'rogue.js'), 'evil');
        expect(() =>
          verifyRuntime({
            runtimeDir: unpackedRuntime,
            sha: SAMPLE_SHA,
            version: SAMPLE_VERSION,
            target: 'linux-x64',
          }),
        ).toThrow(/Unexpected unchecksummed file/);
        rmSync(join(unpackedRuntime, 'lib', 'rogue.js'));

        symlinkSync('/etc/hosts', join(unpackedRuntime, 'lib', 'escape'));
        expect(() =>
          verifyRuntime({
            runtimeDir: unpackedRuntime,
            sha: SAMPLE_SHA,
            version: SAMPLE_VERSION,
            target: 'linux-x64',
          }),
        ).toThrow(/Symlinks are not allowed/);
        rmSync(join(unpackedRuntime, 'lib', 'escape'));
      }

      expect(() =>
        verifyRuntime({
          runtimeDir,
          sha: 'a'.repeat(40),
          version: SAMPLE_VERSION,
          target: 'linux-x64',
        }),
      ).toThrow(/Runtime commit mismatch/);
    });
  });
});
