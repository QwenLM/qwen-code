/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonHookConfig, DaemonHookEventName } from './types.js';

export type DaemonHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export interface DaemonHookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}

export interface DaemonHookEntry {
  kind: 'hook';
  eventName: DaemonHookEventName;
  config: DaemonHookConfig;
  source: DaemonHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off (e.g. 'untrusted'); absent when enabled. */
  disabledReason?: string;
  hookKey?: string;
  health?: DaemonHookHealthStatus;
  muteMessage?: string;
  hookId?: string;
  skillRoot?: string;
}
