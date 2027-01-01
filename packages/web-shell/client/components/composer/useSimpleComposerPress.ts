/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useLayoutEffect,
  useRef,
  type PointerEvent,
  type RefObject,
} from 'react';
import type { VoiceButtonHandle } from '../../voice/VoiceButton';

const HOLD_MS = 300;

interface Press {
  pointerId: number;
  timer: number;
  capture?: ReturnType<VoiceButtonHandle['startHold']>;
}

export function useSimpleComposerPress(
  enabled: boolean,
  ownerKey: string | undefined,
  voice: RefObject<VoiceButtonHandle | null>,
  focus: () => void,
) {
  const press = useRef<Press | null>(null);
  const suppressClick = useRef(false);

  useLayoutEffect(() => {
    if (!enabled) return;
    const cancel = () => {
      const current = press.current;
      if (!current) return;
      press.current = null;
      window.clearTimeout(current.timer);
      current.capture?.abort();
    };
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('blur', cancel);
      cancel();
    };
  }, [enabled, ownerKey]);

  if (!enabled) return undefined;

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const current = press.current;
    if (!current || event.pointerId !== current.pointerId) return;
    press.current = null;
    window.clearTimeout(current.timer);
    if (event.type !== 'pointerup') {
      current.capture?.abort();
    } else if (current.capture) {
      current.capture.release();
    } else {
      focus();
    }
  };

  return {
    onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
      if (event.isPrimary) suppressClick.current = false;
      if (
        press.current ||
        event.button !== 0 ||
        !event.isPrimary ||
        !(event.target instanceof Element) ||
        !event.target.closest('[data-web-shell-hold-to-talk]')
      )
        return;
      // The textarea disappears while recording. Keep release on the row.
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Without reliable release, leave the native text gesture alone.
        return;
      }
      event.preventDefault();
      const current: Press = {
        pointerId: event.pointerId,
        timer: window.setTimeout(() => {
          suppressClick.current = true;
          current.capture = voice.current?.startHold();
        }, HOLD_MS),
      };
      press.current = current;
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onContextMenu(event: React.MouseEvent) {
      if (press.current) event.preventDefault();
    },
    onClickCapture(event: React.MouseEvent) {
      // The synthesized click can land on the control now under the finger.
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
