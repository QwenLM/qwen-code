import type { SettingsLeaveGuard } from '../../hooks/use-settings-leave-guard';

export function guardCoveredHostSwitch(
  guardLeave: SettingsLeaveGuard,
  focusHost: () => void,
  afterFocus: () => void,
): void {
  guardLeave(() => {
    focusHost();
    afterFocus();
  });
}
