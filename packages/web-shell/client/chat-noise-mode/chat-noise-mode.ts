/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeUiPreference } from '../config/desktop-ui-preferences';

export const CHAT_NOISE_MODES = [
  'show-all',
  'hide-successful',
  'hide-all',
  'zen',
] as const;

export type ChatNoiseMode = (typeof CHAT_NOISE_MODES)[number];

export const DEFAULT_CHAT_NOISE_MODE: ChatNoiseMode = 'show-all';

export const CHAT_NOISE_MODE_STORAGE_KEY =
  'qwen-code-web-shell-chat-noise-mode';

export const CHAT_NOISE_MODE_EVENT = 'qwen-code:chat-noise-mode-change';

const listeners = new Set<() => void>();
let fallbackMode: ChatNoiseMode = DEFAULT_CHAT_NOISE_MODE;
let pendingMemoryMode: ChatNoiseMode | null = null;

export function isChatNoiseMode(value: unknown): value is ChatNoiseMode {
  return (
    value === 'show-all' ||
    value === 'hide-successful' ||
    value === 'hide-all' ||
    value === 'zen'
  );
}

export function normalizeChatNoiseMode(value: unknown): ChatNoiseMode {
  return isChatNoiseMode(value) ? value : DEFAULT_CHAT_NOISE_MODE;
}

export function readChatNoiseMode(): ChatNoiseMode {
  if (typeof window === 'undefined') return fallbackMode;
  if (pendingMemoryMode !== null) return pendingMemoryMode;
  try {
    const raw = window.localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY);
    return normalizeChatNoiseMode(raw);
  } catch {
    return fallbackMode;
  }
}

export function writeChatNoiseMode(next: ChatNoiseMode): ChatNoiseMode {
  const normalized = normalizeChatNoiseMode(next);
  fallbackMode = normalized;
  if (typeof window !== 'undefined') {
    try {
      writeUiPreference(CHAT_NOISE_MODE_STORAGE_KEY, normalized);
      pendingMemoryMode = null;
    } catch {
      // Keep the in-memory override when localStorage is unavailable or full
      // so every same-page reader agrees until persistence recovers or
      // another tab pushes a valid value.
      pendingMemoryMode = normalized;
    }
    try {
      window.dispatchEvent(
        new CustomEvent<ChatNoiseMode>(CHAT_NOISE_MODE_EVENT, {
          detail: normalized,
        }),
      );
    } catch {
      // Non-browser runtimes may omit CustomEvent.
    }
  }
  for (const listener of listeners) {
    listener();
  }
  return normalized;
}

export function subscribeChatNoiseMode(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === 'undefined') {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === CHAT_NOISE_MODE_STORAGE_KEY) {
      if (
        event.key === null ||
        event.newValue === null ||
        isChatNoiseMode(event.newValue)
      ) {
        pendingMemoryMode = null;
        fallbackMode = isChatNoiseMode(event.newValue)
          ? event.newValue
          : DEFAULT_CHAT_NOISE_MODE;
      }
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function resetChatNoiseModeFallbackForTests(): void {
  fallbackMode = DEFAULT_CHAT_NOISE_MODE;
  pendingMemoryMode = null;
}
