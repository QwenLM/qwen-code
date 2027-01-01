/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflowPath = path.join(
  repoRoot,
  '.github/workflows/release-qwen-next-npm.yml',
);
const rawWorkflow = readFileSync(workflowPath, 'utf8');
const workflow = parse(rawWorkflow);
const PINNED_ACTION_RE = /^[\w.-]+(?:\/[\w.-]+)+@[0-9a-f]{40}$/;

describe('release-qwen-next-npm workflow', () => {
  it('triggers on path-filtered pull_request dry runs and workflow_dispatch with dry_run defaulting to true', () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      'pull_request',
      'workflow_dispatch',
    ]);
    expect(rawWorkflow).not.toContain('\n  push:');
    expect(workflow.on.pull_request.paths).toEqual(
      expect.arrayContaining([
        '.github/workflows/release-qwen-next-npm.yml',
        'scripts/build-qwen-next-bundle.mjs',
        'scripts/cli-entry.js',
        'scripts/prepare-package.js',
      ]),
    );

    const { inputs } = workflow.on.workflow_dispatch;
    expect(inputs.version).toMatchObject({
      type: 'string',
      required: true,
      default: 'auto',
    });
    expect(inputs.npm_tag).toMatchObject({
      type: 'choice',
      options: ['next', 'beta', 'rc'],
      default: 'next',
    });
    expect(inputs.npm_tag.options).not.toContain('latest');
    expect(inputs.npm_tag.options).not.toContain('preview');
    expect(inputs.npm_tag.options).not.toContain('nightly');
    expect(inputs.dry_run).toMatchObject({
      type: 'boolean',
      required: true,
      default: true,
    });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency).toEqual({
      group:
        "${{ github.event_name == 'workflow_dispatch' && 'release-qwen-next-npm' || format('release-qwen-next-npm-pr-{0}', github.event.pull_request.number) }}",
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });

  it('pins every action to a 40-char SHA and disables persisted checkout credentials', () => {
    const jobs = Object.values(workflow.jobs);
    const steps = jobs.flatMap((job) => job.steps ?? []);
    const actionSteps = steps.filter((step) => Boolean(step.uses));
    const checkoutSteps = actionSteps.filter((step) =>
      step.uses.startsWith('actions/checkout@'),
    );

    expect(actionSteps.length).toBeGreaterThan(0);
    expect(checkoutSteps.length).toBe(2);

    for (const step of actionSteps) {
      expect(step.uses).toMatch(PINNED_ACTION_RE);
    }
    for (const step of checkoutSteps) {
      expect(step.with?.['persist-credentials']).toBe(false);
    }
  });

  it('never interpolates GitHub expressions directly inside run scripts', () => {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (typeof step.run === 'string') {
          expect(step.run, `${jobName} / ${step.name}`).not.toMatch(
            /\$\{\{\s*inputs\./,
          );
          expect(step.run, `${jobName} / ${step.name}`).not.toContain('${{');
        }
      }
    }
  });

  it('builds the dual-engine bundle, packs @qwen-code/qwen-code, guards prerelease tags, and smoke-tests both engines', () => {
    const buildJob = getWorkflowJob(rawWorkflow, 'build');
    const validateStep = getWorkflowStep(buildJob, 'Validate release inputs');
    expect(validateStep).toContain('[[ "${INPUT_VERSION}" == \'auto\' ]]');
    expect(validateStep).toContain(
      'https://registry.npmjs.org/@qwen-code%2fqwen-code',
    );
    expect(validateStep).toContain(
      '^[0-9]+\\.[0-9]+\\.[0-9]+-(beta|next|rc)\\.(0|[1-9][0-9]*)$',
    );
    expect(validateStep).toContain('^(next|beta|rc)$');
    const buildStep = getWorkflowStep(
      buildJob,
      'Install dependencies and build packages',
    );
    expect(buildJob).toContain('pinManagedRuntimeManifest({');
    expect(buildStep).toContain(
      "QWEN_WEB_SHELL_VERSION: '${{ steps.validate.outputs.version }}'",
    );
    const bundleStep = getWorkflowStep(buildJob, 'Bundle dual-engine CLI');
    const packStep = getWorkflowStep(
      buildJob,
      'Prepare and pack @qwen-code/qwen-code (next)',
    );
    const smokeTestStep = getWorkflowStep(
      buildJob,
      'Smoke-test installed tarball',
    );
    const dryRunStep = getWorkflowStep(buildJob, 'Dry-run npm publish check');

    expect(workflow.jobs.build['runs-on']).toBe('ubuntu-24.04');
    expect(workflow.jobs.build.if).toBe(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(workflow.jobs.build.permissions).toEqual({ contents: 'read' });

    expect(bundleStep).toContain(
      'QWEN_BUNDLE_NEXT=1 QWEN_NEXT_VERSION="$VERSION" npm run bundle',
    );
    expect(packStep).toContain(
      'npm run prepare:package -- --next-package --package-version "$VERSION"',
    );
    expect(packStep).toContain('qwen-code-next.tgz');
    expect(packStep).toContain('SHA256SUMS');

    expect(smokeTestStep).toContain('HOME="$RUNNER_TEMP/clean-home"');
    expect(smokeTestStep).toContain(
      'npm install --global --prefix "$RUNNER_TEMP/npm-global" "$RUNNER_TEMP/qwen-next-npm-release/qwen-code-next.tgz"',
    );
    expect(smokeTestStep).toContain('"$QWEN_BIN" --version');
    expect(smokeTestStep).toContain('"$QWEN_NEXT_BIN" --version');
    expect(smokeTestStep).toContain('"$QWEN_BIN" serve --version');
    expect(smokeTestStep).toContain('"$QWEN_BIN" --help > /dev/null');
    expect(smokeTestStep).toContain('"$QWEN_BIN" serve --channel telegram');
    expect(smokeTestStep).toContain('is not supported in this version yet');
    expect(smokeTestStep).toContain('"$QWEN_BIN" --engine=legacy --help');
    expect(smokeTestStep).toContain('extensions');
    expect(smokeTestStep).toContain(
      'QWEN_ENGINE=legacy "$QWEN_BIN" serve --help',
    );
    expect(smokeTestStep).toContain("'--channel'");
    expect(smokeTestStep).toContain('"$QWEN_BIN" --engine=invalid');
    expect(smokeTestStep).toContain('Expected "next" or "legacy"');
    expect(smokeTestStep).toContain('SMOKE_MOCK_OK');
    expect(smokeTestStep).toContain("['-p', 'say hello']");
    expect(smokeTestStep).toContain("['--engine=legacy', '-p', 'say hello']");
    expect(smokeTestStep).toContain("checkServe('next'");
    expect(smokeTestStep).toContain("checkServe('legacy'");

    expect(dryRunStep).toContain("steps.validate.outputs.is_dry_run == 'true'");
    expect(dryRunStep).toContain('--dry-run');
  });

  it('gates publish on main and non-dry-run, requires production-release OIDC, verifies SHA256SUMS, and publishes with provenance', () => {
    const publishJob = getWorkflowJob(rawWorkflow, 'publish');
    const metadataStep = getWorkflowStep(
      publishJob,
      'Validate candidate SHA and artifact metadata',
    );
    const verifyStep = getWorkflowStep(
      publishJob,
      'Verify artifact SHA-256 digests',
    );
    const publishStep = getWorkflowStep(
      publishJob,
      'Publish @qwen-code/qwen-code',
    );

    expect(metadataStep).toContain(
      '^[0-9]+\\.[0-9]+\\.[0-9]+-(beta|next|rc)\\.(0|[1-9][0-9]*)$',
    );
    expect(metadataStep).toContain('^(next|beta|rc)$');
    expect(workflow.jobs.publish.needs).toEqual(['build']);
    expect(workflow.jobs.publish['runs-on']).toBe('ubuntu-24.04');
    expect(workflow.jobs.publish.environment).toEqual({
      name: 'production-release',
    });
    expect(workflow.jobs.publish.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
    });
    expect(workflow.jobs.publish.if).toContain(
      "github.event_name == 'workflow_dispatch'",
    );
    expect(workflow.jobs.publish.if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(workflow.jobs.publish.if).toContain(
      "github.ref == 'refs/heads/main'",
    );
    expect(workflow.jobs.publish.if).toContain(
      "needs.build.outputs.is_dry_run == 'false'",
    );

    expect(verifyStep).toContain('SHA256SUMS');
    expect(verifyStep).toContain('sha256sum -c SHA256SUMS');
    expect(verifyStep).toContain('pkg.name !== "@qwen-code/qwen-code"');
    expect(publishStep).toContain(
      'npm view "@qwen-code/qwen-code@${VERSION}" dist.integrity --json',
    );
    expect(publishStep).toContain('"dist-tags.${NPM_TAG}"');
    expect(publishStep).toContain('[[ "$tagged" == "$VERSION" ]]');
    expect(publishStep).toContain(
      'npm publish "$tarball" --ignore-scripts --provenance --access public --tag="$NPM_TAG"',
    );
  });
});
