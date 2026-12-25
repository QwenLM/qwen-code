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

describe('Batch 4 SDK release build/publish credential isolation', () => {
  for (const [label, filename] of [
    ['TypeScript SDK', 'release-sdk.yml'],
    ['Python SDK', 'release-sdk-python.yml'],
  ]) {
    describe(`${label} (${filename})`, () => {
      const workflow = loadWorkflow(filename);
      const buildJob = workflow.jobs.build;
      const publishJob = workflow.jobs.publish;
      const reportJob = workflow.jobs['report-failure'];

      it('keeps build read-only without production-release environment or publish credentials', () => {
        expect(buildJob).toBeDefined();
        expect(buildJob['runs-on']).toBe('ubuntu-latest');
        expect(buildJob.environment).toBeUndefined();
        expect(buildJob.permissions).toEqual({ contents: 'read' });

        const serialized = JSON.stringify(buildJob);
        expect(serialized).not.toContain('production-release');
        expect(serialized).not.toContain('CI_BOT_PAT');
        expect(serialized).not.toContain('pypa/gh-action-pypi-publish');
        expect(serialized).not.toContain('id-token');
        expect(buildJob.outputs?.release_sha).toBeTruthy();
        expect(buildJob.outputs?.artifact_sha256).toBeTruthy();
        expect(buildJob.outputs?.is_dry_run).toBeTruthy();
      });

      it('runs publish in production-release bound to verified candidate SHA and artifact digest without repo build/test code', () => {
        expect(publishJob).toBeDefined();
        expect(publishJob['runs-on']).toBe('ubuntu-latest');
        expect(publishJob.needs).toEqual(['build']);
        expect(publishJob.environment?.name).toBe('production-release');
        expect(publishJob.if).toContain(
          "needs.build.outputs.is_dry_run == 'false'",
        );
        expect(publishJob.permissions?.issues).toBeUndefined();

        const checkoutStep = publishJob.steps.find((s) =>
          s.uses?.startsWith('actions/checkout@'),
        );
        expect(checkoutStep?.with?.ref).toBe(
          '${{ needs.build.outputs.release_sha }}',
        );

        const serialized = JSON.stringify(publishJob);
        expect(serialized).not.toContain('OPENAI_API_KEY');
        expect(serialized).not.toContain('pnpm install');
        expect(serialized).not.toContain('npm run build');
        expect(serialized).not.toContain('npm run bundle');
        expect(serialized).not.toContain('npm run test');
        expect(serialized).not.toContain('pip install');
        expect(serialized).not.toContain('python -m build');
        expect(serialized).not.toContain('pytest');
        expect(serialized).not.toContain('ruff');
        expect(serialized).not.toContain('mypy');
        expect(serialized).toContain('sha256sum -c');
      });

      it('reports failures from either build or publish in a separate issues-only job', () => {
        expect(reportJob).toBeDefined();
        expect(reportJob.needs).toEqual(['build', 'publish']);
        expect(reportJob.permissions).toEqual({ issues: 'write' });
        expect(reportJob.if).toContain("needs.build.result == 'failure'");
        expect(reportJob.if).toContain("needs.publish.result == 'failure'");
      });
    });
  }

  describe.skipIf(process.platform === 'win32')(
    'publish artifact SHA-256 verification gates fail closed',
    () => {
      const runVerifyStep = (script, env) => {
        const portableScript =
          process.platform === 'linux'
            ? script
            : script.replaceAll('sha256sum -c', 'shasum -a 256 -c');
        return spawnSync('bash', ['-euo', 'pipefail', '-c', portableScript], {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            ...env,
          },
        });
      };

      it('accepts valid TypeScript SDK artifacts and rejects tampered or unexpected files', () => {
        const step = loadWorkflow('release-sdk.yml').jobs.publish.steps.find(
          (s) => s.id === 'verify_artifact',
        );
        expect(step).toBeDefined();

        const runnerTemp = mkdtempSync(path.join(tmpdir(), 'ts-sdk-verify-'));
        tempDirs.push(runnerTemp);
        const dir = path.join(runnerTemp, 'sdk-release');
        mkdirSync(dir, { recursive: true });

        const binariesContent = '[]\n';
        const tgzContent = 'fake-tarball-bytes';
        writeFileSync(
          path.join(dir, 'required-native-binaries.json'),
          binariesContent,
        );
        writeFileSync(path.join(dir, 'sdk.tgz'), tgzContent);
        const sums =
          `${sha256(binariesContent)}  required-native-binaries.json\n` +
          `${sha256(tgzContent)}  sdk.tgz\n`;
        writeFileSync(path.join(dir, 'SHA256SUMS'), sums);
        const manifestDigest = sha256(sums);

        const ok = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
        });
        expect(ok.status, ok.stderr).toBe(0);

        // Tampered tarball must fail closed.
        writeFileSync(path.join(dir, 'sdk.tgz'), 'tampered-bytes');
        const tampered = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
        });
        expect(tampered.status).not.toBe(0);

        // Restore tarball, add unexpected file -> must fail closed.
        writeFileSync(path.join(dir, 'sdk.tgz'), tgzContent);
        writeFileSync(path.join(dir, 'extra.tgz'), 'rogue');
        const extra = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
        });
        expect(extra.status).not.toBe(0);
      });

      it('accepts valid Python SDK artifacts and rejects tampered or unexpected files', () => {
        const step = loadWorkflow(
          'release-sdk-python.yml',
        ).jobs.publish.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();

        const runnerTemp = mkdtempSync(path.join(tmpdir(), 'py-sdk-verify-'));
        tempDirs.push(runnerTemp);
        const dir = path.join(runnerTemp, 'sdk-python-release');
        const distDir = path.join(dir, 'dist');
        mkdirSync(distDir, { recursive: true });

        const whlName = 'qwen_code_sdk-0.1.2rc0-py3-none-any.whl';
        const sdistName = 'qwen_code_sdk-0.1.2rc0.tar.gz';
        const whlBytes = 'fake-wheel';
        const sdistBytes = 'fake-sdist';
        writeFileSync(path.join(distDir, whlName), whlBytes);
        writeFileSync(path.join(distDir, sdistName), sdistBytes);
        const sums =
          `${sha256(whlBytes)}  dist/${whlName}\n` +
          `${sha256(sdistBytes)}  dist/${sdistName}\n`;
        writeFileSync(path.join(dir, 'SHA256SUMS'), sums);
        const manifestDigest = sha256(sums);

        const ok = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
          PACKAGE_VERSION: '0.1.2rc0',
        });
        expect(ok.status, ok.stderr).toBe(0);

        // Wrong expected version must fail closed even with matching digests.
        const wrongVer = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
          PACKAGE_VERSION: '0.1.3',
        });
        expect(wrongVer.status).not.toBe(0);

        // Tampered wheel must fail closed.
        writeFileSync(path.join(distDir, whlName), 'tampered-wheel');
        const tampered = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
          PACKAGE_VERSION: '0.1.2rc0',
        });
        expect(tampered.status).not.toBe(0);

        // Restore wheel, add unexpected file -> must fail closed.
        writeFileSync(path.join(distDir, whlName), whlBytes);
        writeFileSync(path.join(distDir, 'rogue.whl'), 'rogue');
        const extra = runVerifyStep(step.run, {
          RUNNER_TEMP: runnerTemp,
          ARTIFACT_SHA256: manifestDigest,
          PACKAGE_VERSION: '0.1.2rc0',
        });
        expect(extra.status).not.toBe(0);
      });
    },
  );
});
