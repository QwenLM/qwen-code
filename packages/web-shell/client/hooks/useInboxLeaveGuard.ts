/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';

type InboxNavigation = {
  readonly current?: {
    readonly route?: { readonly page: string };
    openPage: (page: 'event-inbox') => void;
  };
};

type InboxTargetPanel = { readonly id: string; readonly mount: string };

export function useInboxLeaveGuard(
  activePanel: string | null,
  message: string,
) {
  const dirtyRef = useRef(false);
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const messageRef = useRef(message);
  messageRef.current = message;
  const blockedNoopRef = useRef(false);
  const onSettingsDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    if (!dirty) blockedNoopRef.current = false;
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
    (
      targetPanel: InboxTargetPanel | undefined,
      navigation: InboxNavigation | null,
    ) => {
      const current = navigation?.current;
      if (
        activePanelRef.current !== 'event-inbox' ||
        (targetPanel?.mount === 'inline' && targetPanel.id === 'event-inbox')
      ) {
        blockedNoopRef.current = false;
        return false;
      }
      if (
        blockedNoopRef.current &&
        dirtyRef.current &&
        current?.route?.page === 'event-inbox'
      ) {
        return true;
      }
      if (confirmLeave()) {
        blockedNoopRef.current = false;
        return false;
      }
      if (current?.route?.page === 'event-inbox') {
        blockedNoopRef.current = true;
      } else {
        blockedNoopRef.current = false;
        current?.openPage('event-inbox');
      }
      return true;
    },
    [confirmLeave],
  );
  return { blockRouteLeave, canLeaveEventInbox, onSettingsDirtyChange };
}
