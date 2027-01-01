// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OVERVIEW_RESUME_HIDDEN_MS,
  OVERVIEW_RESUME_MIN_INTERVAL_MS,
  useOverviewResumeRefresh,
  type UseOverviewResumeRefreshOptions,
} from './use-overview-resume-refresh';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function ResumeHarness(props: UseOverviewResumeRefreshOptions) {
  useOverviewResumeRefresh(props);
  return null;
}

describe('useOverviewResumeRefresh', () => {
  let hidden = false;
  let container: HTMLDivElement;
  let root: Root | null;

  const render = (props: UseOverviewResumeRefreshOptions) => {
    act(() => {
      root!.render(<ResumeHarness {...props} />);
    });
  };
  const dispatchDocument = (event: Event) => {
    act(() => {
      document.dispatchEvent(event);
    });
  };
  const dispatchWindow = (event: Event) => {
    act(() => {
      window.dispatchEvent(event);
    });
  };
  const changeVisibility = (nextHidden: boolean) => {
    hidden = nextHidden;
    dispatchDocument(new Event('visibilitychange'));
  };
  const pageShow = (persisted: boolean) => {
    const event = new Event('pageshow');
    Object.defineProperty(event, 'persisted', { value: persisted });
    dispatchWindow(event);
  };
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T08:00:00.000Z'));
    hidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    delete (document as unknown as Record<string, unknown>).hidden;
    delete (document as unknown as Record<string, unknown>).visibilityState;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not trigger on mount or a visible-only visibilitychange', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });
    expect(onResume).not.toHaveBeenCalled();

    dispatchDocument(new Event('visibilitychange'));
    advance(OVERVIEW_RESUME_HIDDEN_MS * 2);
    expect(onResume).not.toHaveBeenCalled();
  });

  it('triggers once after a hidden interval at or above the threshold and ignores short hides', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });

    changeVisibility(true);
    advance(OVERVIEW_RESUME_HIDDEN_MS - 1);
    changeVisibility(false);
    expect(onResume).not.toHaveBeenCalled();

    advance(OVERVIEW_RESUME_HIDDEN_MS);
    dispatchDocument(new Event('visibilitychange'));
    expect(onResume).not.toHaveBeenCalled();

    changeVisibility(true);
    advance(OVERVIEW_RESUME_HIDDEN_MS);
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);

    dispatchDocument(new Event('visibilitychange'));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('does not reset the hidden timestamp on repeated hidden events', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });

    changeVisibility(true);
    advance(OVERVIEW_RESUME_HIDDEN_MS / 2);
    changeVisibility(true);
    advance(OVERVIEW_RESUME_HIDDEN_MS / 2);
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('throttles recovery triggers within the minimum interval', () => {
    const onResume = vi.fn();
    render({
      enabled: true,
      onResume,
      hiddenThresholdMs: 5_000,
      minIntervalMs: 15_000,
    });

    changeVisibility(true);
    advance(5_000);
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);

    changeVisibility(true);
    advance(5_000);
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);

    advance(9_999);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);
    advance(1);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it('triggers on persisted pageshow only and throttles duplicate signals', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });

    pageShow(false);
    expect(onResume).not.toHaveBeenCalled();

    pageShow(true);
    expect(onResume).toHaveBeenCalledTimes(1);

    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);

    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    pageShow(true);
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it('triggers on online and throttles repeated online events', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });

    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);

    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it('defers hidden online events until the document becomes visible again', () => {
    const onResume = vi.fn();
    render({ enabled: true, onResume });
    changeVisibility(true);
    dispatchWindow(new Event('online'));
    expect(onResume).not.toHaveBeenCalled();
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('consumes a hidden online marker even when the attempt is refused', () => {
    const onResume = vi.fn().mockReturnValue(false);
    render({ enabled: true, onResume });
    changeVisibility(true);
    dispatchWindow(new Event('online'));
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);

    changeVisibility(true);
    changeVisibility(false);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('does not consume the throttle window when resume is refused as busy', () => {
    const onResume = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    render({ enabled: true, onResume });

    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);
    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(3);
  });

  it('does not listen while disabled, and removes listeners when disabled or unmounted', () => {
    const onResume = vi.fn();
    const removeDocumentListener = vi.spyOn(document, 'removeEventListener');
    const removeWindowListener = vi.spyOn(window, 'removeEventListener');

    render({ enabled: false, onResume });
    changeVisibility(true);
    advance(OVERVIEW_RESUME_HIDDEN_MS);
    changeVisibility(false);
    pageShow(true);
    dispatchWindow(new Event('online'));
    expect(onResume).not.toHaveBeenCalled();

    render({ enabled: true, onResume });
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(
      removeDocumentListener.mock.calls.some(
        ([type]) => type === 'visibilitychange',
      ),
    ).toBe(false);

    render({ enabled: false, onResume });
    expect(
      removeDocumentListener.mock.calls.some(
        ([type]) => type === 'visibilitychange',
      ),
    ).toBe(true);
    expect(
      removeWindowListener.mock.calls.filter(
        ([type]) => type === 'pageshow' || type === 'online',
      ),
    ).toHaveLength(2);

    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    pageShow(true);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(1);

    render({ enabled: true, onResume });
    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);

    act(() => {
      root!.unmount();
    });
    root = null;
    advance(OVERVIEW_RESUME_MIN_INTERVAL_MS);
    pageShow(true);
    dispatchWindow(new Event('online'));
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it('uses the latest onResume callback without rebinding listeners', () => {
    const first = vi.fn();
    const second = vi.fn();
    render({ enabled: true, onResume: first });
    render({ enabled: true, onResume: second });

    dispatchWindow(new Event('online'));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
