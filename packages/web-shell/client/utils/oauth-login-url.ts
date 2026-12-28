/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const OAUTH_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type PublicOAuthProviderType =
  | 'github'
  | 'oidc'
  | 'dingtalk'
  | 'wechat'
  | (string & {});

export interface PublicOAuthProvider {
  id: string;
  type: PublicOAuthProviderType;
  label: string;
}

export function parsePublicOAuthProviders(raw: unknown): PublicOAuthProvider[] {
  if (!Array.isArray(raw)) return [];
  const providers: PublicOAuthProvider[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as { id?: unknown; type?: unknown; label?: unknown };
    if (
      typeof item.id === 'string' &&
      OAUTH_SLUG_RE.test(item.id) &&
      typeof item.type === 'string' &&
      OAUTH_SLUG_RE.test(item.type) &&
      typeof item.label === 'string' &&
      item.label.trim().length > 0
    ) {
      providers.push({
        id: item.id,
        type: item.type,
        label: item.label,
      });
    }
  }
  return providers;
}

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
