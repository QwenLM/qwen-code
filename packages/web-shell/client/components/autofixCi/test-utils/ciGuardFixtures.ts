/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
export const makeCiGuardConfig = (
  over: Partial<DaemonAutofixCiStatus['config']> = {},
): DaemonAutofixCiStatus['config'] => ({
  enabled: false,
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
  ...over,
});
export const makeCiGuardStatus = (
  over: Partial<DaemonAutofixCiStatus> = {},
): DaemonAutofixCiStatus =>
  ({
    v: 1,
    available: true,
    health: 'healthy',
    config: makeCiGuardConfig(),
    lastProbe: null,
    openFixPrs: [],
    recentAttempts: [],
    ...over,
  }) as DaemonAutofixCiStatus;
export const makeCiGuardPr = (
  over: Partial<NonNullable<DaemonAutofixCiStatus['openFixPrs']>[number]> = {},
) => ({
  number: 42,
  url: 'https://github.com/acme/demo/pull/42',
  headRefName: 'autofix-ci/main-deadbeef-1234567',
  sig12: 'deadbeef1234',
  runId: 101,
  baseSha: '1234567890ab',
  createdAt: '2026-12-19T06:00:00Z',
  strategy: 'fix' as const,
  ...over,
});
