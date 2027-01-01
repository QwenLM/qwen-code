/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

const releaseWorkflow = readFileSync(
  '.github/workflows/live-host-release.yml',
  'utf8',
);
const syncWorkflow = readFileSync(
  '.github/workflows/sync-live-host-to-oss.yml',
  'utf8',
);

describe('Live Host OSS mirror workflow', () => {
  it('grants the reusable mirror workflow its required token permissions', () => {
    expect(releaseWorkflow).toContain(
      "permissions:\n  actions: 'read'\n  contents: 'read'",
    );
  });

  it('configures the STS session token and authenticates before configuring', () => {
    expect(syncWorkflow).toContain('-t "$ALIBABA_CLOUD_SECURITY_TOKEN"');
    expect(
      syncWorkflow.indexOf("name: 'Authenticate to Aliyun via OIDC'"),
    ).toBeLessThan(
      syncWorkflow.indexOf("name: 'Configure Aliyun OSS credentials'"),
    );
  });

  it('runs only after a stable Live Host release or a manual re-run', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    expect(syncWorkflow).not.toContain('dry_run');

    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "if: \"${{ github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false && github.repository == 'QwenLM/qwen-code' }}\"",
    );
    expect(syncOss).toContain("- 'publish'");
    expect(syncOss).toContain("source: 'artifact'");
    expect(syncOss).not.toContain('secrets: inherit');
    expect(syncOss).toContain("id-token: 'write'");
    expect(syncOss).not.toContain('ALIYUN_OSS_ACCESS_KEY_ID');
    expect(syncOss).not.toContain('ALIYUN_OSS_ACCESS_KEY_SECRET');
    expect(syncWorkflow).toContain("id-token: 'write'");
    expect(syncWorkflow).toContain(
      'aliyun/configure-aliyun-credentials-action@1e5248c8d5d93a8781ac344a68e19a43341e79e6',
    );
    expect(syncWorkflow).toContain('vars.ALIYUN_OIDC_PROVIDER_ARN');
    expect(syncWorkflow).toContain('vars.ALIYUN_OSS_ROLE_ARN');
    expect(syncWorkflow).not.toContain('ALIYUN_OSS_ACCESS_KEY_ID');
    expect(syncWorkflow).not.toContain('ALIYUN_OSS_ACCESS_KEY_SECRET');
  });

  it('rejects a prerelease version that could update the stable feed', () => {
    const prepare = getWorkflowJob(releaseWorkflow, 'prepare');
    const resolveVersion = getWorkflowStep(prepare, 'Resolve version');
    expect(resolveVersion).toContain('if [[ "$version" == *-* ]]');
    expect(resolveVersion).toContain(
      'if [ "$version_is_prerelease" != "${{ inputs.prerelease }}" ]',
    );
    expect(resolveVersion).toContain(
      '::error::The prerelease input must match the Live Host version.',
    );
  });

  it('serializes releases and rejects stable feed downgrades', () => {
    expect(releaseWorkflow).toContain(
      "github.event_name == 'workflow_dispatch' && 'live-host-release'",
    );

    const updateFeed = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'publish'),
      'Update stable Live Host feed',
    );
    expect(updateFeed).toContain(
      'gh release download "$FEED_TAG" --pattern \'Qwen-Live-Host-manifest.json\'',
    );
    expect(updateFeed).toContain('sort -V | tail -n 1');
    expect(updateFeed).toContain(
      '::error::Refusing to replace Live Host feed v$current_version with older v$RELEASE_VERSION.',
    );
  });

  it('publishes qwen-live from the committed pnpm graph', () => {
    const install = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'build_qwen_live'),
      'Install dependencies',
    );
    expect(install).toContain(
      'corepack pnpm install --frozen-lockfile --ignore-scripts',
    );
    expect(install).not.toContain("run: 'npm install");
  });

  it('uploads and verifies one release without an OSS state machine', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    expect(sync).toContain("name: 'production-release'");
    expect(sync).not.toContain('check-live-host-oss-state');
    expect(sync).not.toContain('allow-hidden-missing');

    const versionUpload = getWorkflowStep(
      sync,
      'Upload versioned assets to Aliyun OSS',
    );
    expect(versionUpload).toContain('--prefix "live-host/v${VERSION}"');

    const latestUpload = getWorkflowStep(
      sync,
      'Publish latest manifest to Aliyun OSS',
    );
    expect(latestUpload).toContain("--prefix 'live-host/latest'");
    expect(latestUpload).toContain('Qwen-Live-Host-manifest.json');
    expect(latestUpload).not.toContain('Qwen-Live-Host-arm64.zip');
  });

  it('serializes latest updates and checks the GitHub stable feed', () => {
    expect(syncWorkflow).toContain("group: 'sync-live-host-to-oss'");
    expect(syncWorkflow).not.toContain(
      "group: 'sync-live-host-to-oss-${{ inputs.version }}'",
    );

    const latestCheck = getWorkflowStep(
      getWorkflowJob(syncWorkflow, 'sync'),
      'Confirm latest manifest matches GitHub stable feed',
    );
    expect(latestCheck).toContain("gh release download 'live-host-latest'");
    expect(latestCheck).toContain(
      'cmp dist/live-host/Qwen-Live-Host-manifest.json',
    );
  });

  it('smoke-tests the installed ossutil binary', () => {
    const install = getWorkflowStep(
      getWorkflowJob(syncWorkflow, 'sync'),
      'Install ossutil',
    );
    expect(install).toContain('"$RUNNER_TEMP/ossutil-bin/ossutil" >/dev/null');
  });

  it('verifies Live Host signing against the configured APPLE_TEAM_ID', () => {
    const verify = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'build'),
      'Verify signing and notarization',
    );
    expect(verify).toContain('if [ -z "${APPLE_TEAM_ID:-}" ]; then');
    expect(verify).toContain(
      'grep -qxF "TeamIdentifier=${APPLE_TEAM_ID}" <<<"$signature"',
    );
    expect(verify).not.toContain('NF4574S59H');
  });
});
