/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type MouseEvent, type PointerEvent } from 'react';

const POINTER_DOUBLE_CLICK_WINDOW_MS = 1000;
const TOUCH_DOUBLE_TAP_WINDOW_MS = 350;

export function useComposerButtonPress() {
  const pressWasTouch = useRef(false);
  const continuePress = useRef<{ at: number; touch: boolean } | null>(null);

  // A blur between touch-down and click can move the button out from under
  // the finger (#12462). Keep real mouse presses unprevented so the history
  // panel's outside handler can close it. Touch already closed it on touchstart.
  const touchDownGuard = {
    onTouchStart() {
      pressWasTouch.current = true;
    },
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      pressWasTouch.current = event.pointerType !== 'mouse';
    },
    onMouseDown(event: MouseEvent<HTMLButtonElement>) {
      if (pressWasTouch.current) event.preventDefault();
    },
  };

  function recordContinuePress(event: MouseEvent<HTMLButtonElement>) {
    continuePress.current =
      event.detail > 0
        ? { at: performance.now(), touch: pressWasTouch.current }
        : null;
  }

  function isRepeatedStopPress(event: MouseEvent<HTMLButtonElement>) {
    const previous = continuePress.current;
    continuePress.current = null;
    if (!previous || event.detail <= 0) return false;
    const elapsed = performance.now() - previous.at;
    return (
      (event.detail > 1 && elapsed < POINTER_DOUBLE_CLICK_WINDOW_MS) ||
      (previous.touch &&
        pressWasTouch.current &&
        elapsed < TOUCH_DOUBLE_TAP_WINDOW_MS)
    );
  }

  return { touchDownGuard, recordContinuePress, isRepeatedStopPress };
}
