/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsLeaveGuard } from '../../hooks/use-settings-leave-guard';

export function guardCoveredHostSwitch(
  guardLeave: SettingsLeaveGuard,
  focusHost: () => void,
  refreshHosts: () => void,
): void {
  refreshHosts();
  guardLeave(focusHost);
}
