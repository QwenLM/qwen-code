/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useMemo } from 'react';
import { getDomain } from 'tldts';

const PSL_OPTIONS = {
  allowPrivateDomains: true,
  allowIcannDomains: true,
} as const;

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
  /**
   * Page-origin Bearer token preserved across nested remote-daemon providers so
   * native browser cross-site connections can fall back to the page origin's
   * `/image-proxy` without sending the remote daemon's token to the page
   * origin.
   */
  pageOriginToken?: string;
}

export interface ResolvedImageProxyTarget {
  requestUrl: string;
  token?: string;
  fetch?: typeof globalThis.fetch;
  fetchAsBlob: boolean;
}

export const ImageProxyContext = createContext<ImageProxyConfig | undefined>(
  undefined,
);

export function useImageProxyConfig(): ImageProxyConfig | undefined {
  return useContext(ImageProxyContext);
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  return end === value.length ? value : value.slice(0, end);
}

function resolveAgainstPage(
  baseUrl: string | undefined,
): { pageUrl: URL; targetUrl: URL } | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed || typeof window === 'undefined') return undefined;
  try {
    const pageUrl = new URL(window.location.href);
    const targetUrl = new URL(trimmed, pageUrl.href);
    return { pageUrl, targetUrl };
  } catch {
    return undefined;
  }
}

function isSameOriginAsPage(baseUrl: string | undefined): boolean {
  const pair = resolveAgainstPage(baseUrl);
  if (!pair) return true;
  return pair.targetUrl.origin === pair.pageUrl.origin;
}

export function isSameSiteOrigin(
  pageHref: string,
  baseUrl: string | undefined,
): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return true;
  let pageUrl: URL;
  let targetUrl: URL;
  try {
    pageUrl = new URL(pageHref);
    targetUrl = new URL(trimmed, pageUrl.href);
  } catch {
    return true;
  }
  if (targetUrl.protocol !== pageUrl.protocol) return false;
  if (targetUrl.hostname === pageUrl.hostname) return true;
  // Trailing dots form a distinct site in browsers (`shell.example.test.` vs
  // `daemon.example.test` sends `Sec-Fetch-Site: cross-site`).
  if (targetUrl.hostname.endsWith('.') !== pageUrl.hostname.endsWith('.')) {
    return false;
  }
  const pageDomain = getDomain(pageUrl.hostname, PSL_OPTIONS);
  const targetDomain = getDomain(targetUrl.hostname, PSL_OPTIONS);
  return Boolean(pageDomain && targetDomain && pageDomain === targetDomain);
}

function isSameSiteAsPage(baseUrl: string | undefined): boolean {
  if (typeof window === 'undefined') return true;
  return isSameSiteOrigin(window.location.href, baseUrl);
}

function extractInheritedPageOriginToken(
  inherited: ImageProxyConfig | undefined,
): string | undefined {
  if (!inherited) return undefined;
  if (inherited.pageOriginToken?.trim()) {
    return inherited.pageOriginToken.trim();
  }
  if (isSameOriginAsPage(inherited.baseUrl) && inherited.token?.trim()) {
    return inherited.token.trim();
  }
  return undefined;
}

export function useMergedImageProxyConfig(
  baseUrl?: string,
  token?: string,
  fetch?: typeof globalThis.fetch,
): ImageProxyConfig | undefined {
  const inherited = useImageProxyConfig();
  return useMemo<ImageProxyConfig | undefined>(() => {
    const inheritedPageToken = extractInheritedPageOriginToken(inherited);
    if (baseUrl || token || fetch) {
      const pageOriginToken = isSameOriginAsPage(baseUrl)
        ? token?.trim() || inheritedPageToken
        : inheritedPageToken;
      if (
        inherited &&
        inherited.baseUrl === baseUrl &&
        inherited.token === token &&
        inherited.fetch === fetch &&
        inherited.pageOriginToken === pageOriginToken
      ) {
        return inherited;
      }
      return { baseUrl, token, fetch, pageOriginToken };
    }
    return inherited;
  }, [baseUrl, fetch, inherited, token]);
}

export function resolveImageProxyRequestUrl(
  src: string,
  baseUrl?: string,
): string {
  const path = `/image-proxy?url=${encodeURIComponent(src)}`;
  const trimmed = baseUrl?.trim();
  if (!trimmed) return path;
  const pair = resolveAgainstPage(trimmed);
  if (
    pair &&
    pair.targetUrl.origin === pair.pageUrl.origin &&
    (pair.targetUrl.pathname === '/' || pair.targetUrl.pathname === '')
  ) {
    return path;
  }
  return `${stripTrailingSlashes(trimmed)}${path}`;
}

export function resolveImageProxyTarget(
  src: string,
  config: ImageProxyConfig | undefined,
): ResolvedImageProxyTarget {
  if (!config) {
    return {
      requestUrl: resolveImageProxyRequestUrl(src),
      fetchAsBlob: false,
    };
  }
  const customFetch = config.fetch;
  // Native browser fetches to a cross-site daemon carry `Sec-Fetch-Site:
  // cross-site`, which `/image-proxy` refuses with 403. Fall back to the page
  // origin's `/image-proxy` using only the page origin's own token so the
  // remote daemon's token is never sent to the page origin.
  if (!customFetch && !isSameSiteAsPage(config.baseUrl)) {
    const pageToken = config.pageOriginToken?.trim() || undefined;
    return {
      requestUrl: resolveImageProxyRequestUrl(src),
      token: pageToken,
      fetchAsBlob: Boolean(pageToken),
    };
  }
  const token = config.token?.trim() || undefined;
  const requestUrl = resolveImageProxyRequestUrl(src, config.baseUrl);
  const fetchAsBlob =
    Boolean(token) ||
    Boolean(customFetch) ||
    !isSameOriginAsPage(config.baseUrl);
  return {
    requestUrl,
    token,
    fetch: customFetch,
    fetchAsBlob,
  };
}
