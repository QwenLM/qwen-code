/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef } from 'react';

export function useCapacityRecoveryDraftRestore(dismiss: () => void) {
  const restoreRef = useRef<(() => void) | undefined>(undefined);
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const onClose = useCallback(() => {
    restoreRef.current = undefined;
    dismissRef.current();
  }, []);
  const onCancel = useCallback(() => {
    const restore = restoreRef.current;
    restoreRef.current = undefined;
    dismissRef.current();
    restore?.();
  }, []);
  const schedule = useCallback((restore: (() => void) | undefined) => {
    restoreRef.current = restore;
  }, []);
  return useMemo(
    () => ({ onClose, onCancel, schedule }),
    [onClose, onCancel, schedule],
  );
}
