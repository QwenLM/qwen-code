/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';

export function useInboxLeaveGuard(
  activePanel: string | null,
  message: string,
) {
  const dirtyRef = useRef(false);
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const messageRef = useRef(message);
  messageRef.current = message;
  const onSettingsDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);
  const canLeaveEventInbox = useCallback(
    () =>
      activePanelRef.current !== 'event-inbox' ||
      !dirtyRef.current ||
      window.confirm(messageRef.current),
    [],
  );
  return { canLeaveEventInbox, onSettingsDirtyChange };
}
