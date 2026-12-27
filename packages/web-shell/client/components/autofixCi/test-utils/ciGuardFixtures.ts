/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
export const makeCiGuardConfig = (
  over: Partial<DaemonAutofixCiStatus['config']> = {},
): DaemonAutofixCiStatus['config'] =>
  ({
    enabled: false,
    pollIntervalMinutes: 10,
    mode: 'draft_pr',
    fixStrategy: 'fix_or_revert',
    ...over,
  }) as DaemonAutofixCiStatus['config'];
export const makeCiGuardStatus = (
  over: Partial<DaemonAutofixCiStatus> = {},
): DaemonAutofixCiStatus =>
  ({
    v: 1,
    available: true,
    branch: 'main',
    health: 'healthy',
    config: makeCiGuardConfig(),
    lastProbe: null,
    openFixPrs: [],
    recentAttempts: [],
    ...over,
  }) as DaemonAutofixCiStatus;
export const makeCiGuardPr = (
  over: Partial<NonNullable<DaemonAutofixCiStatus['openFixPrs']>[number]> = {},
) =>
  ({
    number: 42,
    url: 'https://github.com/acme/demo/pull/42',
    ...over,
  }) as NonNullable<DaemonAutofixCiStatus['openFixPrs']>[number];
