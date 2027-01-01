/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

interface KeyboardLayoutApi {
  getLayoutMap?: () => Promise<ReadonlyMap<string, string>>;
  addEventListener?: (type: 'layoutchange', listener: () => void) => void;
  removeEventListener?: (type: 'layoutchange', listener: () => void) => void;
}

export function useKeyboardLayoutMap() {
  const layoutRef = useRef<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    const keyboard =
      typeof navigator === 'undefined'
        ? undefined
        : (navigator as Navigator & { keyboard?: KeyboardLayoutApi }).keyboard;
    if (!keyboard?.getLayoutMap) return;
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      layoutRef.current = null;
      void keyboard.getLayoutMap?.().then(
        (map) => {
          if (generation === request) layoutRef.current = map;
        },
        () => {},
      );
    };
    keyboard.addEventListener?.('layoutchange', refresh);
    refresh();
    return () => {
      generation++;
      keyboard.removeEventListener?.('layoutchange', refresh);
    };
  }, []);
  return layoutRef;
}
