/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WEB_SHELL_PAGES = [
  'event-inbox',
  'plugins',
  'channels',
  'channel-events',
  'live',
  'scheduled-tasks',
  'pr-watches',
  'goals',
  'artifacts',
  'settings',
] as const;
export type WebShellPage = (typeof WEB_SHELL_PAGES)[number];
export type SettingsScope = 'workspace' | 'user';
export function parseSettingsScope(
  raw: string | null | undefined,
): SettingsScope | undefined {
  return raw === 'workspace' || raw === 'user' ? raw : undefined;
}
export interface SessionUrlTarget {
  sessionId?: string;
  workspaceId?: string;
  context?: 'standalone' | 'live';
}
export type WebShellRoute =
  | { page: Exclude<WebShellPage, 'settings'> }
  | { page: 'settings'; category?: string; scope?: SettingsScope }
  | ({ page: 'chat' } & SessionUrlTarget);

export function normalizeNavigationBasePath(basePath = ''): string {
  const base = basePath.replace(/\/+$/, '');
  if (base && (!base.startsWith('/') || /[?#]/.test(base))) {
    throw new Error('Web Shell basePath must be an absolute URL pathname');
  }
  return base;
}

export function isWebShellPage(value: string): value is WebShellPage {
  return WEB_SHELL_PAGES.some((page) => page === value);
}

export function readNavigationUrl(
  url: URL,
  basePath = '',
): WebShellRoute | undefined {
  const base = normalizeNavigationBasePath(basePath);
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
    return undefined;
  }
  const path = url.pathname.slice(base.length).replace(/\/$/, '');
  const context = url.searchParams.get('context');
  const workspaceId = url.searchParams.get('workspace') || undefined;
  const scope: SessionUrlTarget =
    context === 'standalone' || context === 'live'
      ? { context }
      : workspaceId
        ? { workspaceId }
        : {};
  if (!path) return { page: 'chat', ...scope };
  if (isWebShellPage(path.slice(1))) {
    const page = path.slice(1) as WebShellPage;
    if (page === 'settings') {
      const category = url.searchParams.get('category')?.trim() || undefined;
      const settingsScope = parseSettingsScope(url.searchParams.get('scope'));
      return {
        page: 'settings',
        ...(category ? { category } : {}),
        ...(settingsScope ? { scope: settingsScope } : {}),
      };
    }
    return { page };
  }
  const match = path.match(/^\/session\/([^/]+)$/);
  if (!match) return undefined;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  return { page: 'chat', sessionId, ...scope };
}

export function buildSessionLink(
  page: URL,
  target: SessionUrlTarget,
  basePath: string,
  options?: { allowUnscopedPrimary?: boolean },
): string | undefined {
  if (
    !target.sessionId ||
    (!target.workspaceId &&
      !target.context &&
      !options?.allowUnscopedPrimary) ||
    !['http:', 'https:'].includes(page.protocol) ||
    page.origin === 'null' ||
    page.searchParams.has('daemon')
  )
    return undefined;
  const link = buildNavigationUrl(
    new URL(page.origin),
    { page: 'chat', ...target },
    basePath,
  );
  const route = readNavigationUrl(link, basePath);
  return route?.page === 'chat' &&
    route.sessionId === target.sessionId &&
    route.workspaceId === target.workspaceId &&
    route.context === target.context
    ? link.href
    : undefined;
}

export function buildNavigationUrl(
  current: URL,
  route: WebShellRoute,
  basePath = '',
): URL {
  const url = new URL(current);
  const base = normalizeNavigationBasePath(basePath);
  url.pathname =
    route.page !== 'chat'
      ? `${base}/${route.page}`
      : route.sessionId
        ? `${base}/session/${encodeURIComponent(route.sessionId)}`
        : base || '/';
  url.searchParams.delete('workspace');
  url.searchParams.delete('context');
  url.searchParams.delete('category');
  url.searchParams.delete('scope');
  if (
    route.page !== 'event-inbox' ||
    readNavigationUrl(current, base)?.page !== 'event-inbox'
  ) {
    url.searchParams.delete('inboxEvent');
  }
  if (route.page === 'chat' && route.sessionId) {
    if (route.context) url.searchParams.set('context', route.context);
    else if (route.workspaceId) {
      url.searchParams.set('workspace', route.workspaceId);
    }
  } else if (route.page === 'settings') {
    const category = route.category?.trim();
    if (category) url.searchParams.set('category', category);
    const settingsScope = parseSettingsScope(route.scope);
    if (settingsScope) url.searchParams.set('scope', settingsScope);
  }
  return url;
}
