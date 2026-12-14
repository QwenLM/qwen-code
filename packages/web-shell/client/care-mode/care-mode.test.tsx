// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARE_MODE_ATTRIBUTE,
  CARE_MODE_STORAGE_KEY,
  applyCareModeAttribute,
  parseCareModeValue,
  readCareMode,
  subscribeCareMode,
  writeCareMode,
  type CareModeStorageLike,
} from './care-mode.js';
import { useCareMode } from './useCareMode.js';

function createMemoryStorage(
  initial: Record<string, string> = {},
): CareModeStorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('care-mode persistence and attribute synchronization', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    host.remove();
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
  });

  it('defaults to disabled and parses only explicit true/1 values', () => {
    expect(readCareMode(createMemoryStorage())).toBe(false);
    expect(parseCareModeValue(null)).toBe(false);
    expect(parseCareModeValue(undefined)).toBe(false);
    expect(parseCareModeValue('false')).toBe(false);
    expect(parseCareModeValue('0')).toBe(false);
    expect(parseCareModeValue('yes')).toBe(false);
    expect(parseCareModeValue('true')).toBe(true);
    expect(parseCareModeValue('1')).toBe(true);
  });

  it('persists true on enable and removes the key cleanly on disable', () => {
    const storage = createMemoryStorage();
    expect(writeCareMode(true, storage)).toBe(true);
    expect(storage.getItem(CARE_MODE_STORAGE_KEY)).toBe('true');
    expect(readCareMode(storage)).toBe(true);

    expect(writeCareMode(false, storage)).toBe(true);
    expect(storage.getItem(CARE_MODE_STORAGE_KEY)).toBeNull();
    expect(readCareMode(storage)).toBe(false);
  });

  it('degrades safely when storage throws on read or write', () => {
    const broken: CareModeStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readCareMode(broken)).toBe(false);
    expect(writeCareMode(true, broken)).toBe(false);
    expect(writeCareMode(false, broken)).toBe(false);
  });

  it('notifies subscribers on same-tab writes and cross-tab storage events', () => {
    const storage = createMemoryStorage();
    const seen: boolean[] = [];
    const unsubscribe = subscribeCareMode((next) => seen.push(next), storage);

    writeCareMode(true, storage);
    expect(seen).toEqual([true]);

    // Unrelated storage key should be ignored.
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'unrelated-key', newValue: 'true' }),
    );
    expect(seen).toEqual([true]);

    // Cross-tab update for Care Mode key.
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CARE_MODE_STORAGE_KEY,
        newValue: null,
      }),
    );
    expect(seen).toEqual([true, false]);

    // localStorage.clear() emits key: null; falls back to reading current storage.
    storage.setItem(CARE_MODE_STORAGE_KEY, 'true');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(seen).toEqual([true, false, true]);

    unsubscribe();
    writeCareMode(false, storage);
    expect(seen).toEqual([true, false, true]);
  });

  it('applies and removes data-web-shell-care-mode on both root and portal-root', () => {
    const shellRoot = document.createElement('div');
    const portalRoot = document.createElement('div');
    const setSpy = vi.spyOn(shellRoot, 'setAttribute');

    applyCareModeAttribute([shellRoot, portalRoot, null, undefined], true);
    expect(shellRoot.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(portalRoot.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Calling again while already enabled is a no-op.
    applyCareModeAttribute([shellRoot, portalRoot], true);
    expect(setSpy).toHaveBeenCalledTimes(1);

    applyCareModeAttribute([shellRoot, portalRoot], false);
    expect(shellRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(portalRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
  });

  it('syncs multiple useCareMode consumers and applies/clears root+portal attributes via applyTo', () => {
    const shellRoot = document.createElement('div');
    const portalRoot = document.createElement('div');
    let latestA = false;
    let latestB = false;
    let toggleFromA: () => void = () => {};

    function Probe() {
      const a = useCareMode();
      const b = useCareMode();
      const { applyTo } = a;
      latestA = a.enabled;
      latestB = b.enabled;
      toggleFromA = a.toggle;
      // Mirrors the production call site in App.tsx, which applies the
      // attribute to its portal root from a layout effect.
      useLayoutEffect(() => {
        applyTo([shellRoot, portalRoot]);
      }, [applyTo]);
      return null;
    }

    root = createRoot(host);
    act(() => {
      root!.render(<Probe />);
    });
    expect(latestA).toBe(false);
    expect(latestB).toBe(false);
    expect(shellRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(portalRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);

    act(() => {
      toggleFromA();
    });
    expect(latestA).toBe(true);
    expect(latestB).toBe(true);
    expect(shellRoot.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(portalRoot.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');

    act(() => {
      toggleFromA();
    });
    expect(latestA).toBe(false);
    expect(latestB).toBe(false);
    expect(shellRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(portalRoot.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
  });

  it('honors boolean host override in useCareMode without overwriting storage', () => {
    let observed = false;
    function OverrideProbe({ override }: { override?: boolean }) {
      const { enabled } = useCareMode({ override });
      observed = enabled;
      return null;
    }
    root = createRoot(host);
    act(() => {
      root!.render(<OverrideProbe override={true} />);
    });
    expect(observed).toBe(true);
    expect(window.localStorage.getItem(CARE_MODE_STORAGE_KEY)).toBeNull();
  });
});
