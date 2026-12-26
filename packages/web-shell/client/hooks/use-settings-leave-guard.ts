import { useCallback, useRef } from 'react';

export type SettingsLeaveGuard = (
  action: () => void,
  onCancel?: () => void,
) => void;

export function useSettingsLeaveGuard(activePanel: string | null) {
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const guardRef = useRef<SettingsLeaveGuard | null>(null);
  const runningRef = useRef(false);
  const registerCloseGuard = useCallback((guard: SettingsLeaveGuard | null) => {
    guardRef.current = guard;
  }, []);
  const guardLeave = useCallback(
    (action: () => void, onCancel?: () => void) => {
      if (runningRef.current) {
        action();
        return;
      }
      const guard = guardRef.current;
      if (activePanelRef.current !== 'settings' || !guard) {
        action();
        return;
      }
      const run = () => {
        runningRef.current = true;
        try {
          action();
        } finally {
          runningRef.current = false;
        }
      };
      guard(run, onCancel);
    },
    [],
  );
  const runOrBlock = useCallback(
    <T>(action: () => T, blocked: T): T => {
      if (activePanelRef.current !== 'settings' || !guardRef.current) {
        return action();
      }
      let result = blocked;
      guardLeave(() => {
        result = action();
      });
      return result;
    },
    [guardLeave],
  );
  const runPanelChange = useCallback(
    (nextPanel: string | null, action: () => void, onCancel?: () => void) => {
      if (activePanelRef.current === 'settings' && nextPanel !== 'settings') {
        guardLeave(action, onCancel);
        return;
      }
      action();
    },
    [guardLeave],
  );
  return { registerCloseGuard, guardLeave, runOrBlock, runPanelChange };
}
