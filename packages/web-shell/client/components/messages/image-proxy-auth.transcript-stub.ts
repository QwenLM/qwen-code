/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ImageProxyConfig,
  ResolvedImageProxyTarget,
} from './image-proxy-auth';

export const ImageProxyContext = null;

export function useImageProxyConfig(): ImageProxyConfig | undefined {
  return undefined;
}

export function useMergedImageProxyConfig(): ImageProxyConfig | undefined {
  return undefined;
}

export function isSameSiteOrigin(): boolean {
  return true;
}

export function resolveImageProxyRequestUrl(src: string): string {
  return `/image-proxy?url=${encodeURIComponent(src)}`;
}

export function resolveImageProxyTarget(src: string): ResolvedImageProxyTarget {
  return {
    requestUrl: resolveImageProxyRequestUrl(src),
    fetchAsBlob: false,
  };
}
