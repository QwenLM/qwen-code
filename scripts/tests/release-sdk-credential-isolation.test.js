/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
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
import { applyReleaseNotesOverride } from '../generate-changelog.js';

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

describe('Batch 4 Slice 2 finalize-release & Java SDK credential isolation', () => {
  describe('Finalize Stable Release (finalize-release.yml)', () => {
    const workflow = loadWorkflow('finalize-release.yml');
    const prepareJob = workflow.jobs.prepare;
    const draftJob = workflow.jobs.draft;
    const publishJob = workflow.jobs.publish;

    it('keeps prepare zero-checkout without bot PATs, model keys, or production-release environment', () => {
      expect(prepareJob).toBeDefined();
      expect(prepareJob['runs-on']).toBe('ubuntu-latest');
      expect(prepareJob.environment).toBeUndefined();
      const serialized = JSON.stringify(prepareJob);
      expect(serialized).not.toContain('actions/checkout');
      expect(serialized).not.toContain('CI_BOT_PAT');
      expect(serialized).not.toContain('CI_REVIEW_BOT_PAT');
      expect(serialized).not.toContain('CI_DEV_BOT_PAT');
      expect(serialized).not.toContain('OPENAI_API_KEY');
      expect(serialized).not.toContain('pnpm install');
      expect(serialized).not.toContain('node scripts/');
    });

    it('keeps draft read-only without production-release environment or bot PATs', () => {
      expect(draftJob).toBeDefined();
      expect(draftJob['runs-on']).toBe('ubuntu-latest');
      expect(draftJob.needs).toEqual(['prepare']);
      expect(draftJob.environment).toBeUndefined();
      // Load-bearing: the AI-notes step reads PR metadata over GraphQL and is
      // continue-on-error, so contents-only would silently drop the notes.
      expect(draftJob.permissions).toEqual({
        contents: 'read',
        'pull-requests': 'read',
      });
      const serialized = JSON.stringify(draftJob);
      expect(serialized).not.toContain('production-release');
      expect(serialized).not.toContain('CI_BOT_PAT');
      expect(serialized).not.toContain('CI_REVIEW_BOT_PAT');
      expect(serialized).not.toContain('CI_DEV_BOT_PAT');
      const checkoutStep = draftJob.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@'),
      );
      expect(checkoutStep?.with?.ref).toBe(
        '${{ needs.prepare.outputs.release_sha }}',
      );
      expect(checkoutStep?.with?.['persist-credentials']).toBe(false);
    });

    it('keeps publish in production-release without actions/checkout, Node/npm execution, or model keys', () => {
      expect(publishJob).toBeDefined();
      expect(publishJob['runs-on']).toBe('ubuntu-latest');
      expect(publishJob.needs).toEqual(['prepare', 'draft']);
      expect(publishJob.environment?.name).toBe('production-release');
      expect(publishJob.env?.GH_REPO).toBe('${{ github.repository }}');

      const serialized = JSON.stringify(publishJob);
      expect(serialized).not.toContain('actions/checkout');
      expect(serialized).not.toContain('actions/setup-node');
      expect(serialized).not.toContain('OPENAI_API_KEY');
      expect(serialized).not.toContain('pnpm install');
      expect(serialized).not.toContain('npm ci');
      expect(serialized).not.toContain('npm run');
      expect(serialized).not.toContain('node scripts/');
      expect(serialized).toContain('sha256sum -c');
      expect(serialized).toContain('core.hooksPath=/dev/null');
      expect(serialized).toContain('push --no-verify');
    });

    it('applies in-memory release-note override cleanly in generate-changelog.js', () => {
      const original = [
        { tag: 'v0.30.0', body: 'old notes', prerelease: false, draft: false },
        { tag: 'v0.29.0', body: 'older', prerelease: false, draft: false },
      ];
      const overridden = applyReleaseNotesOverride(
        original,
        'v0.30.0',
        '<!-- qwen-release-notes:v2 -->\nnew notes',
      );
      expect(overridden[0].body).toBe(
        '<!-- qwen-release-notes:v2 -->\nnew notes',
      );
      expect(overridden[1].body).toBe('older');
      expect(original[0].body).toBe('old notes');
    });

    it('reads --generated-notes-file in generate-release-notes.js without calling POST /releases/generate-notes', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'gen-notes-file-'));
      tempDirs.push(root);
      const notesFile = path.join(root, 'generated-notes.md');
      writeFileSync(
        notesFile,
        "## What's Changed\n* fix(cli): sample fix by @alice in https://github.com/QwenLM/qwen-code/pull/123\n",
      );
      const binDir = path.join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      const ghLog = path.join(root, 'gh.log');
      const ghStub = path.join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$*" == *"releases/generate-notes"* ]]; then
  echo "unexpected generate-notes POST" >&2
  exit 99
fi
echo '{"data":{"repository":{"pr0":{"number":123,"body":"Fixes bug","labels":{"nodes":[{"name":"bug"}]}}}}}'
`,
        { mode: 0o755 },
      );
      const out = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, 'scripts/generate-release-notes.js'),
          '--repo=QwenLM/qwen-code',
          '--tag=v0.99.0',
          '--previous-tag=v0.98.0',
          `--generated-notes-file=${notesFile}`,
          '--dry-run',
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          },
        },
      );
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout).toContain('sample fix');
      expect(readFileSync(ghLog, 'utf8')).not.toContain(
        'releases/generate-notes',
      );
    });

    it.skipIf(process.platform === 'win32')(
      'verifies finalize artifacts fail closed on tampered digests, symlinks, extra files, and invalid PR numbers',
      () => {
        const step = publishJob.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();
        const portableScript =
          process.platform === 'linux'
            ? step.run
            : step.run.replaceAll('sha256sum -c', 'shasum -a 256 -c');

        const runVerify = (opts = {}) => {
          const runnerTemp = mkdtempSync(
            path.join(tmpdir(), 'finalize-verify-'),
          );
          tempDirs.push(runnerTemp);
          const dir = path.join(runnerTemp, 'finalize-artifacts');
          mkdirSync(dir, { recursive: true });

          const changelog = '# Changelog\n';
          const prs = opts.prs ?? '101\n202\n';
          const notes = '<!-- qwen-release-notes:v2 -->\nSummary\n';
          writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
          writeFileSync(path.join(dir, 'released-prs.txt'), prs);
          const entries = [
            `${sha256(changelog)}  CHANGELOG.md`,
            `${sha256(prs)}  released-prs.txt`,
          ];
          const hasNotes = opts.hasNotes ?? true;
          if (hasNotes) {
            writeFileSync(path.join(dir, 'release-notes.md'), notes);
            entries.push(`${sha256(notes)}  release-notes.md`);
          }
          const sums = `${entries.join('\n')}\n`;
          writeFileSync(path.join(dir, 'SHA256SUMS'), sums);
          const digest = opts.digest ?? sha256(sums);
          if (opts.mutate) opts.mutate(dir);

          return spawnSync('bash', ['-euo', 'pipefail', '-c', portableScript], {
            encoding: 'utf8',
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              RUNNER_TEMP: runnerTemp,
              ARTIFACT_SHA256: digest,
              HAS_RELEASE_NOTES: hasNotes ? 'true' : 'false',
            },
          });
        };

        expect(runVerify().status).toBe(0);
        expect(runVerify({ hasNotes: false }).status).toBe(0);
        expect(
          runVerify({
            mutate: (dir) => writeFileSync(path.join(dir, 'CHANGELOG.md'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runVerify({
            mutate: (dir) => writeFileSync(path.join(dir, 'rogue.txt'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runVerify({
            mutate: (dir) => {
              rmSync(path.join(dir, 'release-notes.md'));
              symlinkSync('/etc/hosts', path.join(dir, 'release-notes.md'));
            },
          }).status,
        ).not.toBe(0);
        expect(runVerify({ prs: '101\n--repo=evil\n' }).status).not.toBe(0);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'pushes verified CHANGELOG.md on exact candidate SHA, stays idempotent on rerun, and refuses diverged branches',
      () => {
        const pushStep = publishJob.steps.find(
          (s) => s.name === 'Commit and push CHANGELOG.md',
        );
        expect(pushStep).toBeDefined();

        const root = mkdtempSync(path.join(tmpdir(), 'finalize-git-push-'));
        tempDirs.push(root);
        const originBare = path.join(root, 'origin.git');
        const seedRepo = path.join(root, 'seed');
        const cleanGitEnv = {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        };

        execFileSync('git', ['init', '--bare', '-q', originBare], {
          env: cleanGitEnv,
        });
        execFileSync('git', ['init', '-q', '-b', 'release/v0.99.0', seedRepo], {
          env: cleanGitEnv,
        });
        execFileSync(
          'git',
          ['-C', seedRepo, 'config', 'user.email', 'bot@test'],
          { env: cleanGitEnv },
        );
        execFileSync('git', ['-C', seedRepo, 'config', 'user.name', 'bot'], {
          env: cleanGitEnv,
        });
        writeFileSync(path.join(seedRepo, 'CHANGELOG.md'), '# Old\n');
        execFileSync('git', ['-C', seedRepo, 'add', 'CHANGELOG.md'], {
          env: cleanGitEnv,
        });
        execFileSync('git', ['-C', seedRepo, 'commit', '-qm', 'release cut'], {
          env: cleanGitEnv,
        });
        execFileSync(
          'git',
          ['-C', seedRepo, 'remote', 'add', 'origin', originBare],
          { env: cleanGitEnv },
        );
        execFileSync(
          'git',
          ['-C', seedRepo, 'push', '-q', 'origin', 'release/v0.99.0'],
          { env: cleanGitEnv },
        );
        const releaseSha = execFileSync(
          'git',
          ['-C', seedRepo, 'rev-parse', 'HEAD'],
          { encoding: 'utf8', env: cleanGitEnv },
        ).trim();

        const script = pushStep.run.replaceAll(
          '"https://github.com/${GITHUB_REPOSITORY}.git"',
          `"file://${originBare}"`,
        );
        const changelogFile = path.join(root, 'CHANGELOG.md');
        writeFileSync(changelogFile, '# New v0.99.0\n');

        const runPush = (sha = releaseSha) => {
          const runnerTemp = mkdtempSync(path.join(root, 'rt-'));
          return spawnSync(
            '/bin/bash',
            ['--norc', '-eo', 'pipefail', '-c', script],
            {
              encoding: 'utf8',
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                HOME: root,
                RUNNER_TEMP: runnerTemp,
                GITHUB_REPOSITORY: 'QwenLM/qwen-code',
                GH_TOKEN: 'ghp_test_token',
                BRANCH_NAME: 'release/v0.99.0',
                RELEASE_SHA: sha,
                RELEASE_TAG: 'v0.99.0',
                CHANGELOG_FILE: changelogFile,
              },
            },
          );
        };

        // 1. Happy path pushes verified CHANGELOG.md commit.
        const ok = runPush();
        expect(ok.status, ok.stderr).toBe(0);
        const pushedContent = execFileSync(
          'git',
          ['-C', originBare, 'show', 'release/v0.99.0:CHANGELOG.md'],
          { encoding: 'utf8', env: cleanGitEnv },
        );
        expect(pushedContent).toBe('# New v0.99.0\n');

        // 2. Rerun after identical changelog commit landed stays idempotent.
        const rerun = runPush();
        expect(rerun.status, rerun.stderr).toBe(0);

        // 3. Diverged remote branch with different commit/content fails closed.
        writeFileSync(path.join(seedRepo, 'README.md'), 'surprise\n');
        execFileSync('git', ['-C', seedRepo, 'add', 'README.md'], {
          env: cleanGitEnv,
        });
        execFileSync(
          'git',
          ['-C', seedRepo, 'commit', '-qm', 'unrelated push'],
          { env: cleanGitEnv },
        );
        execFileSync(
          'git',
          ['-C', seedRepo, 'push', '-qf', 'origin', 'release/v0.99.0'],
          { env: cleanGitEnv },
        );
        const diverged = runPush();
        expect(diverged.status).not.toBe(0);
        expect(diverged.stdout + diverged.stderr).toContain('refusing to push');
      },
    );
  });

  describe('Java SDK (release-sdk-java.yml)', () => {
    const workflow = loadWorkflow('release-sdk-java.yml');
    const verifyJob = workflow.jobs.verify_release;
    const publishJob = workflow.jobs.publish;

    it('keeps verify_release read-only without production-release environment or Maven/GPG secrets', () => {
      expect(verifyJob).toBeDefined();
      expect(verifyJob['runs-on']).toBe('ubuntu-latest');
      expect(verifyJob.needs).toEqual(['prepare', 'java_checks']);
      expect(verifyJob.environment).toBeUndefined();
      expect(verifyJob.permissions).toEqual({ contents: 'read' });
      expect(verifyJob.outputs?.artifact_sha256).toBeTruthy();

      const serialized = JSON.stringify(verifyJob);
      expect(serialized).not.toContain('production-release');
      expect(serialized).not.toContain('CENTRAL_USERNAME');
      expect(serialized).not.toContain('CENTRAL_PASSWORD');
      expect(serialized).not.toContain('MAVEN_GPG_PRIVATE_KEY');
      expect(serialized).not.toContain('MAVEN_GPG_PASSPHRASE');
    });

    it('keeps publish in production-release gated on !inputs.dry_run with zero Node/pnpm/E2E execution', () => {
      expect(publishJob).toBeDefined();
      expect(publishJob['runs-on']).toBe('ubuntu-latest');
      expect(publishJob.needs).toEqual([
        'prepare',
        'java_checks',
        'verify_release',
      ]);
      expect(publishJob.if).toBe('${{ !inputs.dry_run }}');
      expect(publishJob.environment?.name).toBe('production-release');
      expect(publishJob.permissions).toEqual({ contents: 'write' });

      const serialized = JSON.stringify(publishJob);
      expect(serialized).not.toContain('actions/setup-node');
      expect(serialized).not.toContain('pnpm install');
      expect(serialized).not.toContain('npm run build');
      expect(serialized).not.toContain('npm run bundle');
      expect(serialized).not.toContain('run-java-daemon-sdk-e2e');
      expect(serialized).toContain('sha256sum -c');
      expect(serialized).toContain('git config core.hooksPath /dev/null');
      expect(serialized).toContain('git push --no-verify');
    });

    it.skipIf(process.platform === 'win32')(
      'verifies Java SDK release manifest fail closed on tampered jar, mismatched pom.xml, symlink, or extra file',
      () => {
        const step = publishJob.steps.find((s) => s.id === 'verify_artifact');
        expect(step).toBeDefined();
        const portableScript =
          process.platform === 'linux'
            ? step.run
            : step.run.replaceAll('sha256sum -c', 'shasum -a 256 -c');

        const runVerify = (opts = {}) => {
          const root = mkdtempSync(path.join(tmpdir(), 'java-sdk-verify-'));
          tempDirs.push(root);
          const ws = path.join(root, 'ws');
          const sdkDir = path.join(ws, 'packages/sdk-java/qwencode');
          const stageDir = path.join(root, 'sdk-java-release');
          mkdirSync(sdkDir, { recursive: true });
          mkdirSync(stageDir, { recursive: true });

          const pom = '<project><version>0.1.0-alpha</version></project>\n';
          writeFileSync(path.join(sdkDir, 'pom.xml'), opts.wsPom ?? pom);
          const files = {
            'pom.xml': pom,
            'qwencode-sdk-0.1.0-alpha.jar': 'jar-bytes',
            'qwencode-sdk-0.1.0-alpha-sources.jar': 'sources-bytes',
            'qwencode-sdk-0.1.0-alpha-javadoc.jar': 'javadoc-bytes',
          };
          const lines = [];
          for (const [name, body] of Object.entries(files)) {
            writeFileSync(path.join(stageDir, name), body);
            lines.push(`${sha256(body)}  ${name}`);
          }
          const sums = `${lines.join('\n')}\n`;
          writeFileSync(path.join(stageDir, 'SHA256SUMS'), sums);
          const digest = sha256(sums);
          if (opts.mutate) opts.mutate(stageDir);

          return spawnSync('bash', ['-euo', 'pipefail', '-c', portableScript], {
            encoding: 'utf8',
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              RUNNER_TEMP: root,
              GITHUB_WORKSPACE: ws,
              SDK_DIRECTORY: 'packages/sdk-java/qwencode',
              SDK_VERSION: '0.1.0-alpha',
              ARTIFACT_SHA256: digest,
            },
          });
        };

        expect(runVerify().status).toBe(0);
        expect(
          runVerify({ wsPom: '<project>tampered</project>\n' }).status,
        ).not.toBe(0);
        expect(
          runVerify({
            mutate: (dir) =>
              writeFileSync(
                path.join(dir, 'qwencode-sdk-0.1.0-alpha.jar'),
                'evil',
              ),
          }).status,
        ).not.toBe(0);
        expect(
          runVerify({
            mutate: (dir) => writeFileSync(path.join(dir, 'extra.jar'), 'x'),
          }).status,
        ).not.toBe(0);
        expect(
          runVerify({
            mutate: (dir) => {
              rmSync(path.join(dir, 'pom.xml'));
              symlinkSync('/etc/hosts', path.join(dir, 'pom.xml'));
            },
          }).status,
        ).not.toBe(0);
      },
    );
  });
});
