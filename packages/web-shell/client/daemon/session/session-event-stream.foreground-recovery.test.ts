/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindSessionEventStream,
  DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS,
  registerSessionForegroundRecovery,
  waitForSessionEventStreamReconnect,
  type SessionEventStreamHandle,
  type SessionPageHideState,
} from './session-event-stream.js';

const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  'visibilityState',
);
const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'onLine',
);

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
}

function setNavigatorOnLine(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
}

afterEach(() => {
  if (originalVisibilityDescriptor) {
    Object.defineProperty(
      document,
      'visibilityState',
      originalVisibilityDescriptor,
    );
  }
  if (originalOnLineDescriptor) {
    Object.defineProperty(window.navigator, 'onLine', originalOnLineDescriptor);
  }
  vi.useRealTimers();
});

describe('waitForSessionEventStreamReconnect wakeups', () => {
  it.each(['online', 'visibilitychange', 'pageshow'] as const)(
    'cancels reconnect backoff immediately on %s and detaches listeners afterward',
    async (eventKind) => {
      vi.useFakeTimers();
      setVisibilityState('hidden');
      const effectCtrl = new AbortController();
      const reconnectAbortRef: { current: AbortController | undefined } = {
        current: undefined,
      };

      let settled = false;
      const waiting = waitForSessionEventStreamReconnect(
        3,
        { reconnectDelayMs: 1_000, maxReconnectDelayMs: 10_000 },
        effectCtrl.signal,
        reconnectAbortRef,
      ).then(() => {
        settled = true;
      });

      // Backoff would otherwise sleep 4,000ms.
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);

      if (eventKind === 'visibilitychange') {
        // Staying hidden must NOT wake up early.
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        expect(settled).toBe(false);
        setVisibilityState('visible');
        document.dispatchEvent(new Event('visibilitychange'));
      } else if (eventKind === 'online') {
        window.dispatchEvent(new Event('online'));
      } else {
        // Hidden pageshow must not wake early; visible pageshow wakes immediately.
        window.dispatchEvent(new Event('pageshow'));
        await Promise.resolve();
        expect(settled).toBe(false);
        setVisibilityState('visible');
        window.dispatchEvent(new Event('pageshow'));
      }

      await waiting;
      expect(settled).toBe(true);
      expect(reconnectAbortRef.current).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('registerSessionForegroundRecovery', () => {
  it('smoothly restarts a stale live SSE stream when returning to foreground after >20s silence', () => {
    setNavigatorOnLine(true);
    setVisibilityState('hidden');
    let clock = 100_000;
    const parentCtrl = new AbortController();
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: undefined,
    };
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: undefined,
    };

    const { eventStream } = bindSessionEventStream(
      'sess-1',
      parentCtrl.signal,
      eventStreamRef,
    );
    eventStream.lastActivityAt = clock;

    const cleanup = registerSessionForegroundRecovery({
      eventStreamRef,
      reconnectAbortRef,
      now: () => clock,
    });

    try {
      // 15s silence (within 20s threshold) -> keep healthy stream untouched.
      clock += DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS;
      setVisibilityState('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(eventStream.restartRequested).toBe(false);
      expect(eventStream.controller.signal.aborted).toBe(false);

      // 1ms past 20s threshold -> smoothly rebuild with connectReason='resume'.
      clock += 1;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(eventStream.restartRequested).toBe(true);
      expect(eventStream.restartConnectReason).toBe('resume');
      expect(eventStream.controller.signal.aborted).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('rebuilds a live SSE stream on pageshow when stale and wakes an active reconnect backoff', () => {
    setNavigatorOnLine(true);
    setVisibilityState('visible');
    let clock = 50_000;
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: undefined,
    };
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: new AbortController(),
    };

    const cleanup = registerSessionForegroundRecovery({
      eventStreamRef,
      reconnectAbortRef,
      now: () => clock,
    });

    try {
      // First: wake an active backoff wait.
      window.dispatchEvent(new Event('pageshow'));
      expect(reconnectAbortRef.current?.signal.aborted).toBe(true);

      // Second: rebuild a stale stream on pageshow.
      const parentCtrl = new AbortController();
      const { eventStream } = bindSessionEventStream(
        'sess-2',
        parentCtrl.signal,
        eventStreamRef,
      );
      eventStream.lastActivityAt = clock;
      clock += DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS + 5_000;

      window.dispatchEvent(new Event('pageshow'));
      expect(eventStream.restartRequested).toBe(true);
      expect(eventStream.restartConnectReason).toBe('resume');
      expect(eventStream.controller.signal.aborted).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('rebuilds a live stream after an offline -> online transition even within the 20s window, but does not misclassify navigator.onLine=false without an offline event', () => {
    setNavigatorOnLine(false);
    setVisibilityState('visible');
    let clock = 10_000;
    const parentCtrl = new AbortController();
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: undefined,
    };
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: undefined,
    };

    const { eventStream } = bindSessionEventStream(
      'sess-3',
      parentCtrl.signal,
      eventStreamRef,
    );
    eventStream.lastActivityAt = clock;

    const cleanup = registerSessionForegroundRecovery({
      eventStreamRef,
      reconnectAbortRef,
      now: () => clock,
    });

    try {
      // No `offline` event occurred despite navigator.onLine=false (e.g. loopback netns);
      // a spurious `online` within 20s must leave the healthy stream untouched.
      clock += 3_000;
      window.dispatchEvent(new Event('online'));
      expect(eventStream.restartRequested).toBe(false);
      expect(eventStream.controller.signal.aborted).toBe(false);

      // A genuine `offline` -> `online` transition rebuilds immediately even within 20s.
      window.dispatchEvent(new Event('offline'));
      clock += 3_000;
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event('online'));

      expect(eventStream.restartRequested).toBe(true);
      expect(eventStream.restartConnectReason).toBe('resume');
      expect(eventStream.controller.signal.aborted).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('ignores suspended streams, torn-down pagehide states, and events after cleanup', () => {
    setNavigatorOnLine(true);
    setVisibilityState('visible');
    let clock = 200_000;
    const parentCtrl = new AbortController();
    const eventStreamRef: { current: SessionEventStreamHandle | undefined } = {
      current: undefined,
    };
    const reconnectAbortRef: { current: AbortController | undefined } = {
      current: undefined,
    };
    const teardownRef = {
      current: { pageHidden: false } as SessionPageHideState,
    };

    const { eventStream } = bindSessionEventStream(
      'sess-4',
      parentCtrl.signal,
      eventStreamRef,
    );
    eventStream.lastActivityAt = clock;
    eventStream.suspended = true;

    const cleanup = registerSessionForegroundRecovery({
      eventStreamRef,
      reconnectAbortRef,
      teardownRef,
      now: () => clock,
    });

    clock += 60_000;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(eventStream.restartRequested).toBe(false);
    expect(eventStream.controller.signal.aborted).toBe(false);

    // Unsuspend, but mark pageHidden -> must still stay untouched.
    eventStream.suspended = false;
    teardownRef.current.pageHidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(eventStream.restartRequested).toBe(false);

    // Cleanup removes all listeners.
    teardownRef.current.pageHidden = false;
    cleanup();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('online'));
    expect(eventStream.restartRequested).toBe(false);
    expect(eventStream.controller.signal.aborted).toBe(false);
  });
});
