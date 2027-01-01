/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type PointerEvent } from 'react';
import {
  focusFirstShadowMenuItem,
  handleShadowMenuKeyDown,
} from '../ui/shadow-menu';

export function useManagedGitMenu(restoreFocus?: () => void) {
  const handingOff = useRef(false);
  return {
    beginHandoff() {
      handingOff.current = true;
    },
    menuProps: {
      onFocus: focusFirstShadowMenuItem,
      onKeyDownCapture: handleShadowMenuKeyDown,
      // Radix refocuses the exiting menu as the pointer leaves the selected item.
      onPointerOutCapture(event: PointerEvent) {
        if (handingOff.current) event.preventDefault();
      },
      onCloseAutoFocus(event: Event) {
        if (handingOff.current) {
          event.preventDefault();
          handingOff.current = false;
          return;
        }
        if (restoreFocus) {
          event.preventDefault();
          restoreFocus();
        }
      },
    },
  };
}
