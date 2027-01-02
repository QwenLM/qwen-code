/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeUiPreference } from '../config/desktop-ui-preferences';

export const CARE_MODE_STORAGE_KEY = 'qwen-code-web-shell-care-mode';
export const CARE_MODE_ATTRIBUTE = 'data-web-shell-care-mode';
export const CARE_MODE_CHANGE_EVENT = 'qwen-web-shell-care-mode-change';
/** Minimum effective font scale enforced while Care Mode is active (matches xlarge). */
export const CARE_MODE_MIN_FONT_SCALE = 1.3;

export interface CareModeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function isStorageLike(value: unknown): value is CareModeStorageLike {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<CareModeStorageLike>;
  return (
    typeof candidate.getItem === 'function' &&
    typeof candidate.setItem === 'function' &&
    typeof candidate.removeItem === 'function'
  );
}

function resolveStorage(
  storage?: CareModeStorageLike | null,
): CareModeStorageLike | null {
  if (storage !== undefined) {
    return isStorageLike(storage) ? storage : null;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return isStorageLike(window.localStorage) ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function parseCareModeValue(raw: string | null | undefined): boolean {
  return raw === 'true' || raw === '1';
}

export function readCareMode(storage?: CareModeStorageLike | null): boolean {
  const target = resolveStorage(storage);
  if (!target) {
    return false;
  }
  try {
    return parseCareModeValue(target.getItem(CARE_MODE_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function writeCareMode(
  enabled: boolean,
  storage?: CareModeStorageLike | null,
): boolean {
  const target = resolveStorage(storage);
  let persisted = false;
  if (target) {
    try {
      if (storage === undefined) {
        writeUiPreference(CARE_MODE_STORAGE_KEY, enabled ? 'true' : null);
      } else if (enabled) {
        target.setItem(CARE_MODE_STORAGE_KEY, 'true');
      } else {
        target.removeItem(CARE_MODE_STORAGE_KEY);
      }
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<boolean>(CARE_MODE_CHANGE_EVENT, { detail: enabled }),
    );
  }
  return persisted;
}

export function subscribeCareMode(
  listener: (enabled: boolean) => void,
  storage?: CareModeStorageLike | null,
): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  const onCustomChange = (event: Event) => {
    const detail = (event as CustomEvent<boolean>).detail;
    listener(typeof detail === 'boolean' ? detail : readCareMode(storage));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== CARE_MODE_STORAGE_KEY) {
      return;
    }
    if (event.key === CARE_MODE_STORAGE_KEY) {
      listener(parseCareModeValue(event.newValue));
      return;
    }
    listener(readCareMode(storage));
  };
  window.addEventListener(CARE_MODE_CHANGE_EVENT, onCustomChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CARE_MODE_CHANGE_EVENT, onCustomChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function applyCareModeAttribute(
  elements: Iterable<HTMLElement | null | undefined>,
  enabled: boolean,
): void {
  for (const element of elements) {
    if (!element) {
      continue;
    }
    if (enabled) {
      if (element.getAttribute(CARE_MODE_ATTRIBUTE) !== 'true') {
        element.setAttribute(CARE_MODE_ATTRIBUTE, 'true');
      }
    } else if (element.hasAttribute(CARE_MODE_ATTRIBUTE)) {
      element.removeAttribute(CARE_MODE_ATTRIBUTE);
    }
  }
}
