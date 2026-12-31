// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_NOISE_MODES,
  CHAT_NOISE_MODE_EVENT,
  CHAT_NOISE_MODE_STORAGE_KEY,
  DEFAULT_CHAT_NOISE_MODE,
  isChatNoiseMode,
  normalizeChatNoiseMode,
  readChatNoiseMode,
  resetChatNoiseModeFallbackForTests,
  subscribeChatNoiseMode,
  writeChatNoiseMode,
} from './chat-noise-mode';

describe('chat-noise-mode persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChatNoiseModeFallbackForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetChatNoiseModeFallbackForTests();
  });

  it('defaults to show-all when storage is empty or contains invalid values', () => {
    expect(readChatNoiseMode()).toBe(DEFAULT_CHAT_NOISE_MODE);
    expect(DEFAULT_CHAT_NOISE_MODE).toBe('show-all');

    localStorage.setItem(CHAT_NOISE_MODE_STORAGE_KEY, 'unknown-mode');
    expect(readChatNoiseMode()).toBe('show-all');

    expect(isChatNoiseMode('zen')).toBe(true);
    expect(isChatNoiseMode('verbose')).toBe(false);
    expect(normalizeChatNoiseMode(null)).toBe('show-all');
    expect(normalizeChatNoiseMode('hide-all')).toBe('hide-all');
  });

  it('round-trips all four modes and notifies subscribers and CustomEvent listeners', () => {
    const listener = vi.fn();
    const events: string[] = [];
    const onEvent = (event: Event) => {
      events.push((event as CustomEvent<string>).detail);
    };
    const unsubscribe = subscribeChatNoiseMode(listener);
    window.addEventListener(CHAT_NOISE_MODE_EVENT, onEvent);

    try {
      for (const mode of CHAT_NOISE_MODES) {
        expect(writeChatNoiseMode(mode)).toBe(mode);
        expect(localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY)).toBe(mode);
        expect(readChatNoiseMode()).toBe(mode);
      }
      expect(listener).toHaveBeenCalledTimes(CHAT_NOISE_MODES.length);
      expect(events).toEqual([...CHAT_NOISE_MODES]);
    } finally {
      unsubscribe();
      window.removeEventListener(CHAT_NOISE_MODE_EVENT, onEvent);
    }
  });

  it('falls back safely to in-memory state when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    expect(readChatNoiseMode()).toBe('show-all');
    expect(writeChatNoiseMode('zen')).toBe('zen');
    expect(readChatNoiseMode()).toBe('zen');
  });

  it('keeps same-page readers on the memory override when setItem fails but getItem still returns the stale value', () => {
    localStorage.setItem(CHAT_NOISE_MODE_STORAGE_KEY, 'show-all');
    const seen: string[] = [];
    const unsubscribe = subscribeChatNoiseMode(() => {
      seen.push(readChatNoiseMode());
    });
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      });
    try {
      expect(writeChatNoiseMode('zen')).toBe('zen');
      expect(readChatNoiseMode()).toBe('zen');
      expect(seen).toEqual(['zen']);
      expect(localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY)).toBe(
        'show-all',
      );

      setItemSpy.mockRestore();
      localStorage.setItem(CHAT_NOISE_MODE_STORAGE_KEY, 'hide-all');
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: CHAT_NOISE_MODE_STORAGE_KEY,
          newValue: 'hide-all',
        }),
      );
      expect(readChatNoiseMode()).toBe('hide-all');

      const setItemAudit = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(() => {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        });
      writeChatNoiseMode('hide-successful');
      expect(readChatNoiseMode()).toBe('hide-successful');
      setItemAudit.mockRestore();
      writeChatNoiseMode('zen');
      expect(localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY)).toBe('zen');
      expect(readChatNoiseMode()).toBe('zen');
    } finally {
      setItemSpy.mockRestore();
      unsubscribe();
    }
  });

  it('syncs cross-tab updates via window storage events', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeChatNoiseMode(listener);
    try {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'unrelated-key', newValue: 'x' }),
      );
      expect(listener).not.toHaveBeenCalled();

      window.dispatchEvent(
        new StorageEvent('storage', {
          key: CHAT_NOISE_MODE_STORAGE_KEY,
          newValue: 'hide-successful',
        }),
      );
      expect(listener).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new StorageEvent('storage', { key: null }));
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
