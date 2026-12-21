/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useMemo } from 'react';

export interface ImageProxyConfig {
  /**
   * Base URL of the server hosting `/image-proxy`. Empty or same-origin root
   * URLs resolve to relative `/image-proxy`.
   */
  baseUrl?: string;
  /** Bearer token sent as `Authorization: Bearer <token>` when present. */
  token?: string;
  /** Custom fetch override (e.g. a host-supplied authenticated transport). */
  fetch?: typeof globalThis.fetch;
}

export const ImageProxyContext = createContext<ImageProxyConfig | undefined>(
  undefined,
);

export function useImageProxyConfig(): ImageProxyConfig | undefined {
  return useContext(ImageProxyContext);
}

export function useMergedImageProxyConfig(
  baseUrl?: string,
  token?: string,
  fetch?: typeof globalThis.fetch,
): ImageProxyConfig | undefined {
  const inherited = useImageProxyConfig();
  return useMemo<ImageProxyConfig | undefined>(() => {
    if (baseUrl || token || fetch) {
      if (
        inherited &&
        inherited.baseUrl === baseUrl &&
        inherited.token === token &&
        inherited.fetch === fetch
      ) {
        return inherited;
      }
      return { baseUrl, token, fetch };
    }
    return inherited;
  }, [baseUrl, fetch, inherited, token]);
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  return end === value.length ? value : value.slice(0, end);
}

export function resolveImageProxyRequestUrl(
  src: string,
  baseUrl?: string,
): string {
  const path = `/image-proxy?url=${encodeURIComponent(src)}`;
  const trimmed = baseUrl?.trim();
  if (!trimmed) return path;
  if (typeof window !== 'undefined') {
    try {
      const resolved = new URL(trimmed, window.location.href);
      if (
        resolved.origin === window.location.origin &&
        (resolved.pathname === '/' || resolved.pathname === '')
      ) {
        return path;
      }
    } catch {
      // Fall through to string concatenation.
    }
  }
  return `${stripTrailingSlashes(trimmed)}${path}`;
}

export function shouldFetchImageProxyAsBlob(
  config: ImageProxyConfig | undefined,
): boolean {
  if (!config) return false;
  if (config.token?.trim()) return true;
  if (config.fetch) return true;
  const trimmed = config.baseUrl?.trim();
  if (!trimmed || typeof window === 'undefined') return false;
  try {
    const resolved = new URL(trimmed, window.location.href);
    return resolved.origin !== window.location.origin;
  } catch {
    return false;
  }
}
