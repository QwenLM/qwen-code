/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { StandaloneContext } from '../config/standalone';
import {
  DEFAULT_FONT_SCALE_PREFERENCE,
  FONT_SCALE_STORAGE_KEY,
  canStepFontScale,
  cycleFontScalePreference,
  notifyFontScaleStore,
  readStoredFontScalePreference,
  resolveFontScale,
  stepFontScalePreference,
  subscribeFontScaleStore,
  writeStoredFontScalePreference,
  type FontScalePreference,
} from './font-scale';

export interface FontScaleContextValue {
  preference: FontScalePreference;
  scale: number;
  standalone: boolean;
  setPreference: (next: FontScalePreference) => void;
  step: (direction: -1 | 1) => void;
  cycle: () => void;
  canDecrease: boolean;
  canIncrease: boolean;
}

const DEFAULT_CONTEXT_VALUE: FontScaleContextValue = {
  preference: DEFAULT_FONT_SCALE_PREFERENCE,
  scale: 1,
  standalone: false,
  setPreference: (next) => {
    writeStoredFontScalePreference(next);
    notifyFontScaleStore(next);
  },
  step: (direction) => {
    const current = readStoredFontScalePreference();
    const next = stepFontScalePreference(current, direction, 1);
    writeStoredFontScalePreference(next);
    notifyFontScaleStore(next);
  },
  cycle: () => {
    const current = readStoredFontScalePreference();
    const next = cycleFontScalePreference(current, 1);
    writeStoredFontScalePreference(next);
    notifyFontScaleStore(next);
  },
  canDecrease: false,
  canIncrease: true,
};

export const FontScaleContext = createContext<FontScaleContextValue>(
  DEFAULT_CONTEXT_VALUE,
);

const FontScaleProviderParentContext = createContext<
  { standalone: boolean } | undefined
>(undefined);

export interface FontScaleProviderProps {
  /** Override standalone detection (defaults to `StandaloneContext`). */
  standalone?: boolean;
  children?: ReactNode;
}

export function FontScaleProvider({
  standalone,
  children,
}: FontScaleProviderProps) {
  const standaloneFromContext = useContext(StandaloneContext);
  const effectiveStandalone = standalone ?? standaloneFromContext;
  const parent = useContext(FontScaleProviderParentContext);

  if (parent && parent.standalone === effectiveStandalone) {
    return createElement(FontScaleProviderInnerPassThrough, null, children);
  }

  return createElement(
    FontScaleProviderState,
    { standalone: effectiveStandalone },
    children,
  );
}

function FontScaleProviderInnerPassThrough({
  children,
}: {
  children?: ReactNode;
}) {
  return children ?? null;
}

function FontScaleProviderState({
  standalone,
  children,
}: {
  standalone: boolean;
  children?: ReactNode;
}) {
  const [preference, setPreferenceState] = useState<FontScalePreference>(() =>
    readStoredFontScalePreference(),
  );
  const preferenceRef = useRef<FontScalePreference>(preference);
  preferenceRef.current = preference;
  const [systemTick, setSystemTick] = useState(0);

  const scale = useMemo(() => {
    void systemTick;
    return resolveFontScale(preference, { standalone });
  }, [preference, standalone, systemTick]);

  const setPreference = useCallback((next: FontScalePreference) => {
    preferenceRef.current = next;
    setPreferenceState(next);
    writeStoredFontScalePreference(next);
    notifyFontScaleStore(next);
  }, []);

  const step = useCallback(
    (direction: -1 | 1) => {
      const current = preferenceRef.current;
      const currentScale = resolveFontScale(current, { standalone });
      const next = stepFontScalePreference(current, direction, currentScale);
      setPreference(next);
    },
    [setPreference, standalone],
  );

  const cycle = useCallback(() => {
    const current = preferenceRef.current;
    const currentScale = resolveFontScale(current, { standalone });
    const next = cycleFontScalePreference(current, currentScale);
    setPreference(next);
  }, [setPreference, standalone]);

  useEffect(() => {
    const applyPreference = (next: FontScalePreference) => {
      preferenceRef.current = next;
      setPreferenceState(next);
    };
    // Same-page providers follow the announced value rather than re-reading
    // storage: a blocked/partitioned store silently discards the write, and
    // re-reading it would snap the preference back to the default.
    const unsubscribeStore = subscribeFontScaleStore(applyPreference);
    if (typeof window === 'undefined') {
      return unsubscribeStore;
    }
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== FONT_SCALE_STORAGE_KEY) {
        return;
      }
      applyPreference(readStoredFontScalePreference());
    };
    window.addEventListener('storage', handleStorage);
    return () => {
      unsubscribeStore();
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  useEffect(() => {
    if (
      !standalone ||
      preference !== 'system' ||
      typeof window === 'undefined' ||
      typeof document === 'undefined'
    ) {
      return;
    }
    const bump = () => setSystemTick((tick) => tick + 1);
    window.addEventListener('resize', bump);
    window.addEventListener('focus', bump);

    // Changing the browser's default font size fires neither `resize` nor
    // `focus`. A 1rem probe box resizes with the root font size, so observing
    // it catches that change without polling and without touching <html>.
    let probe: HTMLDivElement | undefined;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      probe = document.createElement('div');
      probe.setAttribute('data-web-shell-font-scale-probe', '');
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText =
        'position:absolute;width:1rem;height:1rem;top:0;left:0;visibility:hidden;pointer-events:none;';
      document.body.appendChild(probe);
      observer = new ResizeObserver(bump);
      observer.observe(probe);
    }
    return () => {
      window.removeEventListener('resize', bump);
      window.removeEventListener('focus', bump);
      observer?.disconnect();
      probe?.remove();
    };
  }, [preference, standalone]);

  const value = useMemo<FontScaleContextValue>(
    () => ({
      preference,
      scale,
      standalone,
      setPreference,
      step,
      cycle,
      canDecrease: canStepFontScale(preference, -1, scale),
      canIncrease: canStepFontScale(preference, 1, scale),
    }),
    [cycle, preference, scale, setPreference, standalone, step],
  );

  const parentMarker = useMemo(() => ({ standalone }), [standalone]);

  return createElement(
    FontScaleProviderParentContext.Provider,
    { value: parentMarker },
    createElement(FontScaleContext.Provider, { value }, children),
  );
}
