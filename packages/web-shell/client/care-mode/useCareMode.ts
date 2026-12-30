import { useCallback, useEffect, useState } from 'react';
import {
  applyCareModeAttribute,
  readCareMode,
  subscribeCareMode,
  writeCareMode,
  type CareModeStorageLike,
} from './care-mode.js';

export interface UseCareModeOptions {
  /** Optional host override. When provided as a boolean, takes precedence over localStorage. */
  override?: boolean;
  /** Optional storage override for deterministic unit testing. */
  storage?: CareModeStorageLike | null;
}

export interface UseCareModeResult {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  toggle: () => void;
  applyTo: (elements: Iterable<HTMLElement | null | undefined>) => void;
}

export function useCareMode(options?: UseCareModeOptions): UseCareModeResult {
  const override = options?.override;
  const storage = options?.storage;
  const [storedEnabled, setStoredEnabled] = useState<boolean>(() =>
    readCareMode(storage),
  );

  useEffect(() => {
    setStoredEnabled(readCareMode(storage));
    return subscribeCareMode((next) => {
      setStoredEnabled(next);
    }, storage);
  }, [storage]);

  const enabled = override !== undefined ? override : storedEnabled;

  const setEnabled = useCallback(
    (next: boolean) => {
      setStoredEnabled(next);
      writeCareMode(next, storage);
    },
    [storage],
  );

  const toggle = useCallback(() => {
    setEnabled(!enabled);
  }, [enabled, setEnabled]);

  const applyTo = useCallback(
    (elements: Iterable<HTMLElement | null | undefined>) => {
      applyCareModeAttribute(elements, enabled);
    },
    [enabled],
  );

  return { enabled, setEnabled, toggle, applyTo };
}
