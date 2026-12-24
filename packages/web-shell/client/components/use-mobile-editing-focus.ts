/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, type FocusEvent } from 'react';

const leavesTarget = (event: FocusEvent<HTMLElement>) =>
  !event.currentTarget.contains(event.relatedTarget as Node | null);

/**
 * Focus props for the mobile editing row, published as `data-*` attributes so
 * the stylesheet can drop `:has(textarea:focus, …)` and `:has(:focus-visible)`,
 * whose broad style invalidation dominated session-switch and editor frames.
 */
export function useMobileEditingFocus() {
  const [keysFocused, setKeysFocused] = useState(false);
  const [focusVisible, setFocusVisible] = useState(false);

  return {
    keysFocused,
    keysProps: {
      onFocus: () => setKeysFocused(true),
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (leavesTarget(event)) setKeysFocused(false);
      },
    },
    actionsProps: {
      'data-focus-visible': focusVisible ? 'true' : undefined,
      onFocus: (event: FocusEvent<HTMLElement>) => {
        try {
          setFocusVisible(event.target.matches(':focus-visible'));
        } catch {
          setFocusVisible(false);
        }
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (leavesTarget(event)) setFocusVisible(false);
      },
    },
  };
}
