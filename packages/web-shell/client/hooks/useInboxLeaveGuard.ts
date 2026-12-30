/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';

type InboxNavigation = {
  readonly current?: { openPage: (page: 'event-inbox') => void };
};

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
  const confirmLeave = useCallback(
    () => !dirtyRef.current || window.confirm(messageRef.current),
    [],
  );
  const canLeaveEventInbox = useCallback(
    () => activePanelRef.current !== 'event-inbox' || confirmLeave(),
    [confirmLeave],
  );
  const blockRouteLeave = useCallback(
    (targetInlinePanel: string | null, navigation: InboxNavigation | null) => {
      if (
        activePanelRef.current !== 'event-inbox' ||
        targetInlinePanel === 'event-inbox' ||
        confirmLeave()
      ) {
        return false;
      }
      navigation?.current?.openPage('event-inbox');
      return true;
    },
    [confirmLeave],
  );
  return { blockRouteLeave, canLeaveEventInbox, onSettingsDirtyChange };
}
