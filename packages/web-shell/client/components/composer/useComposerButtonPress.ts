/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type MouseEvent, type PointerEvent } from 'react';

const TOUCH_DOUBLE_TAP_WINDOW_MS = 350;

export function useComposerButtonPress() {
  const pressWasTouch = useRef(false);
  const ignoreStopTapUntil = useRef(0);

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
    ignoreStopTapUntil.current =
      pressWasTouch.current && event.detail > 0
        ? event.timeStamp + TOUCH_DOUBLE_TAP_WINDOW_MS
        : 0;
  }

  function isRepeatedStopPress(event: MouseEvent<HTMLButtonElement>) {
    // WebKit reports detail 1 for both taps. Chromium can count a deliberate
    // Stop as click 3, so consume only the second activation.
    const repeatedTap =
      pressWasTouch.current &&
      event.detail > 0 &&
      event.timeStamp < ignoreStopTapUntil.current;
    ignoreStopTapUntil.current = 0;
    return repeatedTap || event.detail === 2;
  }

  return { touchDownGuard, recordContinuePress, isRepeatedStopPress };
}
