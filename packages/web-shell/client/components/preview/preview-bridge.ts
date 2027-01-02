/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isLoopbackHostname } from '../../config/daemon';

export const PREVIEW_BRIDGE_CHANNEL = 'qwen-preview-bridge';
export const MAX_PREVIEW_DIAGNOSTICS = 50;

export interface PreviewBridgeSession {
  bridgeId: string;
  proxyUrl: string;
  proxyOrigin: string;
  nonce: string;
}

export interface PickedElementPayload {
  url: string;
  selector: string;
  tagName: string;
  role?: string;
  accessibleName?: string;
  textPreview: string;
  outerHtmlSnippet: string;
  bounds: { x: number; y: number; width: number; height: number };
  keepInspecting?: boolean;
}

export interface PreviewDiagnosticEvent {
  id: string;
  kind:
    | 'console-error'
    | 'console-warn'
    | 'runtime-error'
    | 'unhandled-rejection';
  message: string;
  stack?: string;
}

export type PreviewBridgeMessage =
  | { type: 'bridge-ready' | 'navigation-changed'; payload: { href: string } }
  | { type: 'inspect-mode-changed'; payload: { enabled: false } }
  | { type: 'element-picked'; payload: PickedElementPayload }
  | { type: 'diagnostic-event'; payload: PreviewDiagnosticEvent };

export function isLoopbackPreviewUrl(url: URL): boolean {
  return isLoopbackHostname(url.hostname);
}

function sessionsUrl(baseUrl: string) {
  return new URL(
    'api/preview-bridge/sessions',
    baseUrl.endsWith('/') ? baseUrl : baseUrl + '/',
  ).href;
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

export async function createPreviewBridgeSession(
  baseUrl: string,
  token: string | undefined,
  targetUrl: string,
  hostOrigin: string,
  signal?: AbortSignal,
): Promise<PreviewBridgeSession> {
  const response = await fetch(sessionsUrl(baseUrl), {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({ targetUrl, hostOrigin }),
    signal,
  });
  if (!response.ok) {
    let message = `Failed to start preview bridge (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (typeof body.error === 'string' && body.error) message = body.error;
    } catch {
      // Fall back to status text.
    }
    throw new Error(message);
  }
  return (await response.json()) as PreviewBridgeSession;
}

export async function deletePreviewBridgeSession(
  baseUrl: string,
  token: string | undefined,
  bridgeId: string,
): Promise<void> {
  await fetch(`${sessionsUrl(baseUrl)}/${encodeURIComponent(bridgeId)}`, {
    method: 'DELETE',
    headers: authHeaders(token),
  });
}

const MAX_FIELD_CHARS = 4000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FIELD_CHARS;
}

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isText(value);
}

function isTagName(value: string): boolean {
  return /^[a-zA-Z][\w:.-]*$/.test(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDiagnosticKind(
  value: unknown,
): value is PreviewDiagnosticEvent['kind'] {
  return (
    value === 'console-error' ||
    value === 'console-warn' ||
    value === 'runtime-error' ||
    value === 'unhandled-rejection'
  );
}

function readBounds(
  value: unknown,
): PickedElementPayload['bounds'] | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const { x, y, width, height } = record;
  if (isNumber(x) && isNumber(y) && isNumber(width) && isNumber(height)) {
    return { x, y, width, height };
  }
  return undefined;
}

// The proxied page authors these messages, so every field the panel reads is
// re-checked here instead of being trusted through the declared union.
function parseBridgePayload(
  type: unknown,
  payload: Record<string, unknown>,
): PreviewBridgeMessage | undefined {
  switch (type) {
    case 'bridge-ready':
    case 'navigation-changed': {
      const href = payload['href'];
      return isText(href) ? { type, payload: { href } } : undefined;
    }
    case 'inspect-mode-changed': {
      // Only the toolbar turns inspection on; a proxied page may cancel it.
      // Accepting `true` here would let the page enable element picking itself
      // and then push composer context without any host-side action.
      if (payload['enabled'] !== false) return undefined;
      return { type, payload: { enabled: false } };
    }
    case 'element-picked': {
      const {
        url,
        selector,
        tagName,
        role,
        accessibleName,
        textPreview,
        outerHtmlSnippet,
        keepInspecting,
      } = payload;
      const bounds = readBounds(payload['bounds']);
      if (
        !isText(url) ||
        !isText(selector) ||
        !isText(tagName) ||
        !isTagName(tagName) ||
        !isText(textPreview) ||
        !isText(outerHtmlSnippet) ||
        !isOptionalText(role) ||
        !isOptionalText(accessibleName) ||
        !bounds ||
        (keepInspecting !== undefined && typeof keepInspecting !== 'boolean')
      ) {
        return undefined;
      }
      return {
        type,
        payload: {
          url,
          selector,
          tagName,
          role,
          accessibleName,
          textPreview,
          outerHtmlSnippet,
          bounds,
          keepInspecting,
        },
      };
    }
    case 'diagnostic-event': {
      const { id, kind, message, stack } = payload;
      if (
        !isText(id) ||
        !isDiagnosticKind(kind) ||
        !isText(message) ||
        !isOptionalText(stack)
      ) {
        return undefined;
      }
      return {
        type,
        payload: { id, kind, message, stack },
      };
    }
    default:
      return undefined;
  }
}

export function parsePreviewBridgeMessage(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  expectedOrigin: string,
  expectedNonce: string,
  expectedSource: MessageEventSource | null,
): PreviewBridgeMessage | undefined {
  if (!expectedSource || event.source !== expectedSource) return undefined;
  if (event.origin !== expectedOrigin) return undefined;
  const data = asRecord(event.data);
  if (
    !data ||
    data['channel'] !== PREVIEW_BRIDGE_CHANNEL ||
    data['nonce'] !== expectedNonce
  ) {
    return undefined;
  }
  const type = data['type'];
  const payload = asRecord(data['payload']);
  if (!payload) return undefined;
  return parseBridgePayload(type, payload);
}

export function appendPreviewDiagnostic(
  list: readonly PreviewDiagnosticEvent[],
  next: PreviewDiagnosticEvent,
): PreviewDiagnosticEvent[] {
  return [...list.slice(1 - MAX_PREVIEW_DIAGNOSTICS), next];
}

export function formatPickedElementForComposer(
  el: PickedElementPayload,
  displayUrl?: string,
): string {
  const lines: string[] = ['[Web Preview Element]'];
  const url = (displayUrl || el.url)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  lines.push(`- URL: ${url}`);
  const selector = el.selector.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  const longestSelectorRun = Math.max(
    0,
    ...Array.from(selector.matchAll(/`+/g), (match) => match[0].length),
  );
  const selectorDelimiter = '`'.repeat(Math.max(1, longestSelectorRun + 1));
  lines.push(`- Selector: ${selectorDelimiter}${selector}${selectorDelimiter}`);
  const tagName = isTagName(el.tagName) ? el.tagName : 'element';
  const meta: string[] = [`<${tagName}>`];
  if (el.role) meta.push(`role=${JSON.stringify(el.role)}`);
  if (el.accessibleName) {
    meta.push(`name=${JSON.stringify(el.accessibleName)}`);
  }
  meta.push(
    `bounds=${el.bounds.x},${el.bounds.y} ${el.bounds.width}x${el.bounds.height}`,
  );
  lines.push(`- Element: ${meta.join(' · ')}`);
  if (el.textPreview) {
    lines.push(`- Text: ${JSON.stringify(el.textPreview)}`);
  }
  if (el.outerHtmlSnippet) {
    let longestRun = 0;
    for (const match of el.outerHtmlSnippet.matchAll(/`+/g)) {
      longestRun = Math.max(longestRun, match[0].length);
    }
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    lines.push(`${fence}html`);
    lines.push(el.outerHtmlSnippet);
    lines.push(fence);
  }
  return `${lines.join('\n')}\n`;
}

export function formatDiagnosticsForComposer(
  events: readonly PreviewDiagnosticEvent[],
  displayUrl: string,
): string {
  const recent = events.slice(-15);
  const count =
    recent.length === events.length
      ? recent.length
      : `latest ${recent.length} of ${events.length}`;
  const lines: string[] = [
    `[Web Preview Console Diagnostics (${count})]`,
    `- URL: ${displayUrl}`,
  ];
  for (const event of recent) {
    lines.push(`- [${event.kind}] ${event.message}`);
    if (event.stack) {
      const firstLines = event.stack.split('\n').slice(0, 4).join('\n');
      lines.push('```');
      lines.push(firstLines);
      lines.push('```');
    }
  }
  return `${lines.join('\n')}\n`;
}
