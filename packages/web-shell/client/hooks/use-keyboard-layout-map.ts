/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';

interface KeyboardLayoutApi {
  getLayoutMap?: () => Promise<ReadonlyMap<string, string>>;
  addEventListener?: (type: 'layoutchange', listener: () => void) => void;
  removeEventListener?: (type: 'layoutchange', listener: () => void) => void;
}

function getKeyboardLayoutApi(): KeyboardLayoutApi | undefined {
  return typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { keyboard?: KeyboardLayoutApi }).keyboard;
}

export function useKeyboardLayoutMap() {
  const layoutRef = useRef<ReadonlyMap<string, string> | null>(null);
  const [, setLayoutVersion] = useState(0);
  useEffect(() => {
    const keyboard = getKeyboardLayoutApi();
    if (!keyboard?.getLayoutMap) return;
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      const hadLayout = layoutRef.current !== null;
      layoutRef.current = null;
      if (hadLayout) setLayoutVersion((version) => version + 1);
      void keyboard.getLayoutMap?.().then(
        (map) => {
          if (generation !== request) return;
          layoutRef.current = map;
          setLayoutVersion((version) => version + 1);
        },
        () => {
          if (generation === request) {
            setLayoutVersion((version) => version + 1);
          }
        },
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
