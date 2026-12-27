/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import { t } from '../../i18n/index.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';

/**
 * Warns that permission rules edited on disk wait for a restart. While `isReady`
 * is false nothing listens, and an early notice is kept for later.
 */
export function usePermissionsRestartNotice(
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  isReady = true,
): void {
  useEffect(() => {
    if (!isReady) return;
    const listener = () => {
      addItem(
        {
          type: MessageType.WARNING,
          text: t(
            'Permission rules changed on disk. Restart Qwen Code to apply them.',
          ),
        },
        Date.now(),
      );
    };
    appEvents.on(AppEvent.PermissionsRestartRequired, listener);
    return () => {
      appEvents.off(AppEvent.PermissionsRestartRequired, listener);
    };
  }, [addItem, isReady]);
}
