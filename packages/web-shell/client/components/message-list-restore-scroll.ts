/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';

export function useTranscriptBottomScrollSettle(opts: {
  catchingUpRef: MutableRefObject<boolean | undefined>;
  followPausedByUserRef: MutableRefObject<boolean>;
  hasPendingScroll: () => boolean;
  setShouldFollow: (follow: boolean) => void;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}) {
  const {
    catchingUpRef,
    followPausedByUserRef,
    hasPendingScroll,
    setShouldFollow,
    scrollToBottom,
  } = opts;
  const hasPendingScrollRef = useRef(hasPendingScroll);
  hasPendingScrollRef.current = hasPendingScroll;
  const frameRef = useRef<number | undefined>(undefined);
  const settleFrameRef = useRef<number | undefined>(undefined);

  const cancel = useCallback(() => {
    if (frameRef.current !== undefined) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = undefined;
    }
    if (settleFrameRef.current !== undefined) {
      window.cancelAnimationFrame(settleFrameRef.current);
      settleFrameRef.current = undefined;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  const schedule = useCallback(() => {
    cancel();
    const scrollIfStillFollowing = () => {
      if (
        catchingUpRef.current ||
        followPausedByUserRef.current ||
        hasPendingScrollRef.current()
      ) {
        return;
      }
      setShouldFollow(true);
      scrollToBottom('auto');
    };

    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = undefined;
      scrollIfStillFollowing();
      settleFrameRef.current = window.requestAnimationFrame(() => {
        settleFrameRef.current = undefined;
        scrollIfStillFollowing();
      });
    });
  }, [
    cancel,
    catchingUpRef,
    followPausedByUserRef,
    scrollToBottom,
    setShouldFollow,
  ]);

  return { cancel, schedule };
}
