/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function getOAuthReturnTo(href: string): string {
  try {
    const url = new URL(href);
    url.searchParams.delete('oauth_error');
    const candidate = `${url.pathname}${url.search}`;
    if (candidate.startsWith('/') && !candidate.startsWith('//')) {
      return candidate;
    }
  } catch {
    // Fall back to the app root for unparseable or opaque locations.
  }
  return '/';
}

export function buildOAuthLoginUrl(
  baseUrl: string,
  providerId: string,
  returnTo: string,
): string {
  const root = baseUrl.replace(/\/+$/, '');
  return `${root}/auth/oauth/login/${encodeURIComponent(providerId)}?returnTo=${encodeURIComponent(returnTo)}`;
}

export function buildOAuthLoginUrlForHref(
  baseUrl: string,
  providerId: string,
  href: string,
): string {
  return buildOAuthLoginUrl(baseUrl, providerId, getOAuthReturnTo(href));
}
