/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import { mapCiGuardStatusToAlert } from './use-ci-guard-inbox-alerts';

const BASE_CONFIG: DaemonAutofixCiStatus['config'] = {
  enabled: true,
  branch: '',
  workflows: [],
  ignoreWorkflows: [],
  pollIntervalMinutes: 10,
  mode: 'draft_pr',
  fixStrategy: 'fix_or_revert',
  maxOpenFixPrs: 1,
  maxChangedFiles: 10,
  maxNetLines: 300,
  protectedPaths: ['.github/workflows/**'],
  autoRerunInfra: true,
  infraFailurePatterns: [],
  pushRemote: 'auto',
  closeStaleDraftOnGreen: true,
};

const makeStatus = (over: Partial<DaemonAutofixCiStatus> = {}) =>
  ({
    v: 1,
    available: true,
    health: 'healthy',
    config: BASE_CONFIG,
    lastProbe: null,
    openFixPrs: [],
    recentAttempts: [],
    ...over,
  }) as DaemonAutofixCiStatus;

describe('mapCiGuardStatusToAlert', () => {
  it('returns null for unavailable/disabled/healthy states and emits p0/p1 alerts on failures', () => {
    for (const status of [
      makeStatus({
        available: false,
        reason: 'not-a-repository',
        health: 'unknown',
      }),
      makeStatus({ owner: 'acme', repo: 'demo', branch: 'main' }),
      makeStatus({
        owner: 'acme',
        repo: 'demo',
        branch: 'main',
        health: 'failing',
        config: { ...BASE_CONFIG, enabled: false },
      }),
    ]) {
      expect(mapCiGuardStatusToAlert('/repo', status)).toBeNull();
    }

    const base = {
      owner: 'acme',
      repo: 'app',
      branch: 'main',
      health: 'failing' as const,
    };
    const probeFailure = {
      action: 'fix' as const,
      actionable: true,
      branch: 'main',
      tipSha: 'abc123',
      lastGreenSha: 'def456',
      checkedAt: '2026-12-19T06:00:00Z',
      reason: 'Unit tests failed',
      failure: {
        runId: 10,
        runAttempt: 1,
        runUrl: 'https://github.com/acme/app/actions/runs/10',
        workflowName: 'CI',
        headSha: 'abc123',
        signatureKey: 'ci::unit::test:foo',
        sig12: 'deadbeef1234',
        allInfra: false,
        failedJobs: [],
      },
    };
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({ ...base, lastProbe: probeFailure }),
      ),
    ).toMatchObject({
      workspaceCwd: '/repo/app',
      repoLabel: 'acme/app',
      branch: 'main',
      sig12: 'deadbeef1234',
      severity: 'p0',
      runUrl: 'https://github.com/acme/app/actions/runs/10',
    });

    const openPr = {
      number: 77,
      url: 'https://github.com/acme/app/pull/77',
      headRefName: 'autofix-ci/main-deadbeef-abc1234',
      sig12: 'deadbeef1234',
      runId: 10,
      baseSha: 'abc123',
      createdAt: '2026-12-19T06:05:00Z',
      strategy: 'fix' as const,
    };
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({ ...base, openFixPrs: [openPr] }),
      ),
    ).toMatchObject({
      severity: 'p1',
      prNumber: 77,
      prUrl: 'https://github.com/acme/app/pull/77',
    });
  });
});
