import type { SettingsLeaveGuard } from '../../hooks/use-settings-leave-guard';

export function guardCoveredHostSwitch(
  guardLeave: SettingsLeaveGuard,
  focusHost: () => void,
  refreshHosts: () => void,
): void {
  refreshHosts();
  guardLeave(focusHost);
}
