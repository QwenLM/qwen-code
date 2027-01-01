/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';

export function useManagedDialogFocus() {
  const opener = useRef<Element | null>(null);
  return {
    onOpenAutoFocus(event: Event) {
      // By now the compact drawer has returned focus to its expand button.
      opener.current = getShadowAwareActiveElement(event.target as Element);
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      const target = opener.current;
      if (
        target instanceof HTMLElement &&
        target.isConnected &&
        isFocusUnclaimed(target.getRootNode())
      ) {
        target.focus({ preventScroll: true });
      }
    },
  };
}
