/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const loadWorkflow = (filename) =>
  parse(
    readFileSync(path.join(repoRoot, '.github/workflows', filename), 'utf8'),
  );

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const runVerifyScript = (script, env, cwd) => {
  const portableScript =
    process.platform === 'linux'
      ? script
      : script.replaceAll('sha256sum -c', 'shasum -a 256 -c');
  return spawnSync('bash', ['-euo', 'pipefail', '-c', portableScript], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...env,
    },
  });
};

describe('Batch 4 Slice 3 Live Host, VS Code Companion & Chrome Extension isolation', () => {
  describe('Live Host Release (live-host-release.yml)', () => {
    const workflow = loadWorkflow('live-host-release.yml');
    const testJob = workflow.jobs.test_live_host;
    const buildJob = workflow.jobs.build;
    const buildQwenLiveJob = workflow.jobs.build_qwen_live;
    const publishJob = workflow.jobs.publish;

    it('isolates Live Host tests and qwen-live npm builds into read-only jobs without signing or publish secrets', () => {
      expect(testJob).toBeDefined();
      expect(testJob.permissions).toEqual({ contents: 'read' });
      expect(testJob.environment).toBeUndefined();
      const testSerialized = JSON.stringify(testJob);
      expect(testSerialized).not.toContain('APPLE_CERTIFICATE');
      expect(testSerialized).not.toContain('MAC_CSC_LINK');
      expect(testSerialized).not.toContain('APPLE_API_KEY');
      expect(testSerialized).not.toContain('NPM_TOKEN');

      expect(buildJob.needs).toEqual(['prepare', 'test_live_host']);
      expect(JSON.stringify(buildJob)).not.toContain('npm test');

      expect(buildQwenLiveJob).toBeDefined();
      expect(buildQwenLiveJob['runs-on']).toBe('ubuntu-latest');
      expect(buildQwenLiveJob.permissions).toEqual({ contents: 'read' });
      expect(buildQwenLiveJob.environment).toBeUndefined();
      const npmBuildSerialized = JSON.stringify(buildQwenLiveJob);
      expect(npmBuildSerialized).not.toContain('NPM_TOKEN');
      expect(npmBuildSerialized).not.toContain('id-token');
      expect(npmBuildSerialized).not.toContain('production-release');
    });

    it('runs publish inside production-release with zero checkout or workspace builds and explicit digest verification', () => {
      expect(publishJob.environment?.name).toBe('production-release');
      expect(publishJob.needs).toEqual(['prepare', 'build', 'build_qwen_live']);
      const serialized = JSON.stringify(publishJob);
      expect(serialized).not.toContain('actions/checkout');
      expect(serialized).not.toContain('pnpm install');
      expect(serialized).not.toContain('npm run build');
      expect(serialized).toContain('sha256sum -c');
      const npmPublishStep = publishJob.steps.find(
        (s) => s.name === 'Publish @qwen-code/qwen-live',
      );
      expect(npmPublishStep?.run).toContain(
        'npm publish "$tarball" --ignore-scripts',
      );
    });

    it.skipIf(process.platform === 'win32')(
      'verifies macOS and qwen-live artifacts fail closed on tampered files, extra files, or symlinks',
      () => {
        const step = publishJob.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();

        const runCase = (opts = {}) => {
          const root = mkdtempSync(path.join(tmpdir(), 'live-host-verify-'));
          tempDirs.push(root);
          const runnerTemp = path.join(root, 'rt');
          const releaseAssets = path.join(root, 'release-assets');
          const macManifestDir = path.join(
            runnerTemp,
            'live-host-macos-manifest',
          );
          const npmDir = path.join(runnerTemp, 'qwen-live-npm');
          mkdirSync(releaseAssets, { recursive: true });
          mkdirSync(macManifestDir, { recursive: true });
          mkdirSync(npmDir, { recursive: true });

          const macFiles = [
            'Qwen-Live-Host-arm64.dmg',
            'Qwen-Live-Host-arm64.zip',
            'Qwen-Live-Host-manifest.json',
            'Qwen-Live-Host-x64.dmg',
            'Qwen-Live-Host-x64.zip',
          ];
          const macSums =
            macFiles
              .map((name) => {
                const body = `bytes-${name}`;
                writeFileSync(path.join(releaseAssets, name), body);
                return `${sha256(body)}  ${name}`;
              })
              .join('\n') + '\n';
          writeFileSync(path.join(macManifestDir, 'SHA256SUMS'), macSums);

          const tgzBytes = 'fake-qwen-live-tgz';
          writeFileSync(path.join(npmDir, 'qwen-live.tgz'), tgzBytes);
          const npmSums = `${sha256(tgzBytes)}  qwen-live.tgz\n`;
          writeFileSync(path.join(npmDir, 'SHA256SUMS'), npmSums);

          if (opts.mutate)
            opts.mutate({ releaseAssets, macManifestDir, npmDir });

          return runVerifyScript(
            step.run,
            {
              RUNNER_TEMP: runnerTemp,
              MACOS_ARTIFACT_SHA256: sha256(macSums),
              QWEN_LIVE_ARTIFACT_SHA256: sha256(npmSums),
            },
            root,
          );
        };

        expect(runCase().status).toBe(0);
        expect(
          runCase({
            mutate: ({ releaseAssets }) =>
              writeFileSync(
                path.join(releaseAssets, 'Qwen-Live-Host-arm64.dmg'),
                'tampered',
              ),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: ({ npmDir }) =>
              writeFileSync(path.join(npmDir, 'qwen-live.tgz'), 'tampered'),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: ({ releaseAssets }) =>
              writeFileSync(path.join(releaseAssets, 'rogue.dmg'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: ({ npmDir }) => {
              rmSync(path.join(npmDir, 'qwen-live.tgz'));
              symlinkSync('/etc/hosts', path.join(npmDir, 'qwen-live.tgz'));
            },
          }).status,
        ).not.toBe(0);
      },
    );
  });

  describe('VS Code IDE Companion Release (release-vscode-companion.yml)', () => {
    const workflow = loadWorkflow('release-vscode-companion.yml');
    const prepareJob = workflow.jobs.prepare;
    const buildJob = workflow.jobs.build;
    const collectDryRunJob = workflow.jobs['collect-dry-run'];
    const publishJob = workflow.jobs.publish;

    it('pins release_sha, keeps dry runs out of production-release, and removes checkout and issues:write from publish', () => {
      expect(prepareJob.outputs?.release_sha).toBeTruthy();
      const buildCheckout = buildJob.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@'),
      );
      expect(buildCheckout?.with?.ref).toBe(
        '${{ needs.prepare.outputs.release_sha }}',
      );
      expect(buildCheckout?.with?.['persist-credentials']).toBe(false);

      expect(collectDryRunJob).toBeDefined();
      expect(collectDryRunJob.environment).toBeUndefined();
      expect(collectDryRunJob.if).toBe(
        "${{ needs.prepare.outputs.is_dry_run == 'true' }}",
      );

      expect(publishJob.if).toBe(
        "${{ needs.prepare.outputs.is_dry_run == 'false' }}",
      );
      expect(publishJob.environment?.name).toBe('production-release');
      expect(publishJob.permissions).toEqual({ contents: 'read' });
      const publishSerialized = JSON.stringify(publishJob);
      expect(publishSerialized).not.toContain('actions/checkout');
      expect(publishSerialized).toContain('sha256sum -c');
    });

    it.skipIf(process.platform === 'win32')(
      'verifies all 5 VSIX artifacts and digests fail closed on tampering, extra files, or symlinks',
      () => {
        const step = publishJob.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();
        const targets = [
          'darwin-arm64',
          'darwin-x64',
          'linux-x64',
          'universal',
          'win32-x64',
        ];
        const version = '0.32.0';

        const runCase = (opts = {}) => {
          const root = mkdtempSync(path.join(tmpdir(), 'vscode-verify-'));
          tempDirs.push(root);
          const dir = path.join(root, 'vsix-artifacts');
          mkdirSync(dir, { recursive: true });
          for (const target of targets) {
            const name = `qwen-code-vscode-companion-${version}-${target}.vsix`;
            const bytes = `vsix-${target}`;
            writeFileSync(path.join(dir, name), bytes);
            writeFileSync(
              path.join(dir, `SHA256SUMS-${target}.txt`),
              `${sha256(bytes)}  ${name}\n`,
            );
          }
          if (opts.mutate) opts.mutate(dir);
          return runVerifyScript(step.run, { RELEASE_VERSION: version }, root);
        };

        expect(runCase().status).toBe(0);
        expect(
          runCase({
            mutate: (dir) =>
              writeFileSync(
                path.join(
                  dir,
                  `qwen-code-vscode-companion-${version}-linux-x64.vsix`,
                ),
                'tampered',
              ),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: (dir) => writeFileSync(path.join(dir, 'extra.vsix'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: (dir) => {
              const target = `qwen-code-vscode-companion-${version}-universal.vsix`;
              rmSync(path.join(dir, target));
              symlinkSync('/etc/hosts', path.join(dir, target));
            },
          }).status,
        ).not.toBe(0);
      },
    );
  });

  describe('Chrome Extension Release (release-chrome-extension.yml)', () => {
    const workflow = loadWorkflow('release-chrome-extension.yml');
    const buildJob = workflow.jobs.build;
    const publishJob = workflow.jobs.publish;

    it('pins release_sha and verifies artifact SHA-256 digests before Chrome Web Store OAuth exchange', () => {
      expect(buildJob.outputs?.release_sha).toBeTruthy();
      expect(buildJob.outputs?.artifact_sha256).toBeTruthy();
      expect(publishJob.environment?.name).toBe('production-release');
      expect(publishJob.if).toBe(
        "${{ needs.build.outputs.is_dry_run == 'false' }}",
      );
      const verifyIdx = publishJob.steps.findIndex(
        (s) => s.id === 'verify_artifact',
      );
      const uploadIdx = publishJob.steps.findIndex(
        (s) => s.name === 'Upload to the Chrome Web Store',
      );
      expect(verifyIdx).toBeGreaterThan(-1);
      expect(verifyIdx).toBeLessThan(uploadIdx);
    });

    it.skipIf(process.platform === 'win32')(
      'verifies Chrome extension zip and SHA256SUMS fail closed on tampering, extra files, or symlinks',
      () => {
        const step = publishJob.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();

        const runCase = (opts = {}) => {
          const root = mkdtempSync(path.join(tmpdir(), 'chrome-verify-'));
          tempDirs.push(root);
          const zipBytes = 'fake-chrome-zip';
          writeFileSync(
            path.join(root, 'chrome-extension-store.zip'),
            zipBytes,
          );
          const sums = `${sha256(zipBytes)}  chrome-extension-store.zip\n`;
          writeFileSync(path.join(root, 'SHA256SUMS'), sums);
          if (opts.mutate) opts.mutate(root);
          return runVerifyScript(
            step.run,
            { ARTIFACT_SHA256: sha256(sums) },
            root,
          );
        };

        expect(runCase().status).toBe(0);
        expect(
          runCase({
            mutate: (root) =>
              writeFileSync(
                path.join(root, 'chrome-extension-store.zip'),
                'tampered',
              ),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: (root) => writeFileSync(path.join(root, 'rogue.zip'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runCase({
            mutate: (root) => {
              rmSync(path.join(root, 'chrome-extension-store.zip'));
              symlinkSync(
                '/etc/hosts',
                path.join(root, 'chrome-extension-store.zip'),
              );
            },
          }).status,
        ).not.toBe(0);
      },
    );
  });
});
