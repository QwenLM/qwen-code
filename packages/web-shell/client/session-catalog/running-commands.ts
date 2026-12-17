/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionLiveState,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

export type RunningCommandSamples = NonNullable<
  DaemonSessionLiveState['runningCommands']
>;

export type SessionWithRunningCommands = DaemonSessionSummary & {
  runningCommands?: RunningCommandSamples;
};
