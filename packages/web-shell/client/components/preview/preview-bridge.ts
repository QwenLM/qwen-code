/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PREVIEW_BRIDGE_CHANNEL = 'qwen-preview-bridge';
export const MAX_PREVIEW_DIAGNOSTICS = 50;

export interface PreviewBridgeSession {
  bridgeId: string;
  proxyUrl: string;
  proxyOrigin: string;
  nonce: string;
  expiresAt: number;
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
  viewport: { width: number; height: number };
  keepInspecting?: boolean;
}

export interface PreviewDiagnosticEvent {
  id: string;
  kind:
    | 'console-error'
    | 'console-warn'
    | 'runtime-error'
    | 'unhandled-rejection';
  timestamp: number;
  message: string;
  stack?: string;
  sourceUrl?: string;
}

export type PreviewBridgeMessage =
  | { type: 'bridge-ready'; payload: { href: string; title: string } }
  | { type: 'navigation-changed'; payload: { href: string; title: string } }
  | { type: 'inspect-mode-changed'; payload: { enabled: boolean } }
  | { type: 'element-picked'; payload: PickedElementPayload }
  | { type: 'diagnostic-event'; payload: PreviewDiagnosticEvent };

export function isLoopbackPreviewUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]') return true;
  const octets = host.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.slice(1).every((o) => /^\d+$/.test(o) && Number(o) <= 255)
  );
}

function buildDaemonUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.startsWith('/') ? path.slice(1) : path;
  return new URL(normalizedPath, normalizedBase).href;
}

function authHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (token) {
    headers['authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function createPreviewBridgeSession(
  baseUrl: string,
  token: string | undefined,
  targetUrl: string,
  hostOrigin: string,
  signal?: AbortSignal,
): Promise<PreviewBridgeSession> {
  const response = await fetch(
    buildDaemonUrl(baseUrl, '/api/preview-bridge/sessions'),
    {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ targetUrl, hostOrigin }),
      signal,
    },
  );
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
  const headers: Record<string, string> = {};
  if (token) headers['authorization'] = `Bearer ${token}`;
  await fetch(
    buildDaemonUrl(
      baseUrl,
      `/api/preview-bridge/sessions/${encodeURIComponent(bridgeId)}`,
    ),
    {
      method: 'DELETE',
      headers,
    },
  );
}

export function parsePreviewBridgeMessage(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  expectedOrigin: string,
  expectedNonce: string,
  expectedSource: MessageEventSource | null,
): PreviewBridgeMessage | undefined {
  if (!expectedSource || event.source !== expectedSource) return undefined;
  if (event.origin !== expectedOrigin) return undefined;
  const data = event.data as Record<string, unknown> | null | undefined;
  if (
    !data ||
    typeof data !== 'object' ||
    data['channel'] !== PREVIEW_BRIDGE_CHANNEL ||
    data['nonce'] !== expectedNonce
  ) {
    return undefined;
  }
  const type = data['type'];
  const payload = data['payload'];
  if (!payload || typeof payload !== 'object') return undefined;
  if (
    type === 'bridge-ready' ||
    type === 'navigation-changed' ||
    type === 'inspect-mode-changed' ||
    type === 'element-picked' ||
    type === 'diagnostic-event'
  ) {
    return { type, payload } as PreviewBridgeMessage;
  }
  return undefined;
}

export function appendPreviewDiagnostic(
  list: readonly PreviewDiagnosticEvent[],
  next: PreviewDiagnosticEvent,
): PreviewDiagnosticEvent[] {
  const merged = [...list, next];
  return merged.length > MAX_PREVIEW_DIAGNOSTICS
    ? merged.slice(merged.length - MAX_PREVIEW_DIAGNOSTICS)
    : merged;
}

export function formatPickedElementForComposer(
  el: PickedElementPayload,
  displayUrl?: string,
): string {
  const lines: string[] = ['[Web Preview Element]'];
  lines.push(`- URL: ${displayUrl || el.url}`);
  lines.push(`- Selector: \`${el.selector}\``);
  const meta: string[] = [`<${el.tagName}>`];
  if (el.role) meta.push(`role="${el.role}"`);
  if (el.accessibleName) meta.push(`name="${el.accessibleName}"`);
  meta.push(
    `bounds=${el.bounds.x},${el.bounds.y} ${el.bounds.width}x${el.bounds.height}`,
  );
  lines.push(`- Element: ${meta.join(' · ')}`);
  if (el.textPreview) {
    lines.push(`- Text: "${el.textPreview}"`);
  }
  if (el.outerHtmlSnippet) {
    lines.push('```html');
    lines.push(el.outerHtmlSnippet);
    lines.push('```');
  }
  return `${lines.join('\n')}\n`;
}

export function formatDiagnosticsForComposer(
  events: readonly PreviewDiagnosticEvent[],
  displayUrl: string,
): string {
  const lines: string[] = [
    `[Web Preview Console Diagnostics (${events.length})]`,
    `- URL: ${displayUrl}`,
  ];
  for (const event of events.slice(-15)) {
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
