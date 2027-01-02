/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';

import { isLoopbackBind } from './loopback-binds.js';
import { previewRequestDiagnostics } from './preview-request-diagnostics.js';

export const PREVIEW_BRIDGE_CHANNEL = 'qwen-preview-bridge';
const MAX_ACTIVE_BRIDGES = 16;
const IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_HTML_BUFFER_BYTES = 4 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 60 * 1000;

interface ValidatedPreviewBridgeTarget {
  url: URL;
  connectHost: string;
  connectPort: number;
}

interface PreviewBridgeEntry {
  lastActivity: number;
  close: () => void;
}

export function validatePreviewBridgeTarget(
  rawUrl: unknown,
  daemonPort: number,
): ValidatedPreviewBridgeTarget | { error: string } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { error: 'targetUrl must be a non-empty string.' };
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { error: 'targetUrl is not a valid URL.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'targetUrl must use http or https.' };
  }
  if (url.username || url.password) {
    return { error: 'targetUrl must not include credentials.' };
  }
  if (url.hostname.endsWith('.')) {
    return { error: 'targetUrl hostname must not end with a dot.' };
  }
  if (!isLoopbackBind(url.hostname)) {
    return {
      error: 'Preview bridge only supports loopback development servers.',
    };
  }
  // Node reads an explicit port 0 as "unset" and dials 80/443, which would
  // slip past the daemon-port rejection below.
  if (url.port === '0') {
    return { error: 'targetUrl must not use port 0.' };
  }
  const connectPort = Number(
    url.port || (url.protocol === 'https:' ? 443 : 80),
  );
  if (daemonPort > 0 && connectPort === daemonPort) {
    return { error: 'Cannot proxy the daemon origin.' };
  }
  const connectHost = url.hostname === '[::1]' ? '::1' : url.hostname;
  return {
    url,
    connectHost,
    connectPort,
  };
}

function parseBridgeHostOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === raw.trim()
    ) {
      return parsed.origin;
    }
  } catch {
    // Reject malformed hostOrigin values.
  }
  return undefined;
}

export function rewriteCspForPreviewBridge(
  csp: string,
  scriptHash?: string,
): string {
  const directives = csp
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const filtered = directives.filter(
    (directive) => !/^frame-ancestors(?:\s|$)/i.test(directive),
  );
  if (!scriptHash) return filtered.join('; ');
  const hashToken = `'${scriptHash}'`;
  // A nonce or hash makes browsers ignore unsafe-inline. In its absence,
  // adding a hash would disable the page's other inline scripts.
  const permitsInline = (sources: string) =>
    /'unsafe-inline'/i.test(sources) &&
    !/'(?:nonce|sha256|sha384|sha512)-[^']+'/i.test(sources);
  let hasScriptPolicy = false;
  let defaultSrcValues: string | undefined;

  const updated = filtered.map((directive) => {
    // `script-src-elem` overrides `script-src` for injected <script> elements,
    // so whichever the page declares has to carry the bridge hash.
    if (/^script-src(?:-elem)?(?:\s|$)/i.test(directive)) {
      hasScriptPolicy = true;
      if (permitsInline(directive) || directive.includes(hashToken)) {
        return directive;
      }
      return `${directive} ${hashToken}`;
    }
    if (/^default-src(?:\s|$)/i.test(directive)) {
      defaultSrcValues = directive.replace(/^default-src\s*/i, '').trim();
    }
    return directive;
  });

  if (
    !hasScriptPolicy &&
    defaultSrcValues !== undefined &&
    !permitsInline(defaultSrcValues)
  ) {
    updated.push(
      `script-src ${defaultSrcValues ? `${defaultSrcValues} ` : ''}${hashToken}`,
    );
  }
  return updated.join('; ');
}

export function buildPreviewBridgeScript(
  hostOrigin: string,
  nonce: string,
): string {
  return `(() => {
  if (window.self === window.top) return;
  const CHANNEL = ${JSON.stringify(PREVIEW_BRIDGE_CHANNEL)};
  const HOST_ORIGIN = ${JSON.stringify(hostOrigin)};
  const NONCE = ${JSON.stringify(nonce)};
  const OVERLAY_ATTR = 'data-qwen-preview-overlay';
  let inspecting = false;
  let overlay = null;
  let label = null;
  let diagCount = 0;

  const post = (type, payload) => {
    try {
      window.parent.postMessage({ channel: CHANNEL, nonce: NONCE, type, payload }, HOST_ORIGIN);
    } catch {}
  };

  const clip = (value, max) => {
    const str = String(value ?? '').trim();
    return str.length > max ? str.slice(0, max - 1) + '\\u2026' : str;
  };

  const errorHeader = (err) => {
    const name = err.name || 'Error';
    return err.message ? name + ': ' + err.message : name;
  };

  const normalizeStack = (err) => {
    if (!err) return undefined;
    const header = errorHeader(err);
    const headerLine = header.split('\\n')[0];
    const raw = typeof err.stack === 'string' ? err.stack : '';
    if (!raw) return headerLine;
    if (raw.startsWith(header)) {
      const frames = raw.slice(header.length);
      if (!frames) return headerLine;
      return headerLine + (frames.startsWith('\\n') ? frames : '\\n' + frames);
    }
    if (raw === headerLine) return headerLine;
    const staleHeader = /^(?:[A-Za-z_$][\\w$]*)?(?:Error|Exception)(?: \\[[^\\]]+\\])?:/;
    const newline = raw.indexOf('\\n');
    if (newline >= 0) {
      const firstLine = raw.slice(0, newline);
      const rest = raw.slice(newline);
      const nextLine = rest.replace(/^\\r?\\n/, '').split(/\\r?\\n/, 1)[0] || '';
      if (
        staleHeader.test(firstLine) &&
        /^(?:\\s+at\\s|\\S*@)/.test(nextLine)
      ) {
        return headerLine + rest;
      }
    } else if (staleHeader.test(raw)) {
      return headerLine;
    }
    return headerLine + (raw.startsWith('\\n') ? raw : '\\n' + raw);
  };

  const formatArg = (arg) => {
    if (arg instanceof Error) return errorHeader(arg);
    if (typeof arg === 'string') return arg;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  };

  const emitDiagnostic = (kind, message, stack) => {
    diagCount += 1;
    post('diagnostic-event', {
      id: 'd-' + Date.now().toString(36) + '-' + diagCount,
      kind,
      message: clip(message, 1000),
      stack: stack ? clip(stack, 2000) : undefined,
    });
  };

  for (const level of ['error', 'warn']) {
    const orig = console[level];
    if (typeof orig === 'function') {
      console[level] = function (...args) {
        try {
          const text = args.map(formatArg).join(' ');
          const errArg =
            args.find((a) => a instanceof Error && a.stack) ??
            args.find((a) => a instanceof Error);
          emitDiagnostic(
            level === 'error' ? 'console-error' : 'console-warn',
            text,
            errArg ? normalizeStack(errArg) : undefined,
          );
        } catch {}
        return orig.apply(this, args);
      };
    }
  }

  window.addEventListener('error', (event) => {
    const err = event.error;
    emitDiagnostic(
      'runtime-error',
      event.message || (err && err.message) || 'Runtime error',
      err && err.stack ? normalizeStack(err) : undefined,
    );
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    emitDiagnostic(
      'unhandled-rejection',
      reason instanceof Error ? reason.message : formatArg(reason),
      reason instanceof Error ? normalizeStack(reason) : undefined,
    );
  });

  const escapeIdent = (value) => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (c) => '\\\\' + c);
  };

  const isUnique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };

  const SENSITIVE = '[data-sensitive],input[type="password" i],input[type="hidden" i]';
  const selectorFor = (el) => {
    if (!el || el.nodeType !== 1) return '';
    // Use only the DOM structure inside a sensitive subtree. Attribute
    // values from the original DOM must not reappear through the selector.
    const structural = el.closest(SENSITIVE);
    const testId = !structural && el.getAttribute('data-testid');
    if (testId) {
      const sel = '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      if (isUnique(sel)) return sel;
    }
    if (!structural && el.id) {
      const sel = '#' + escapeIdent(el.id);
      if (isUnique(sel)) return sel;
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth += 1) {
      let part = cur.tagName.toLowerCase();
      if (!structural && cur.id) {
        parts.unshift('#' + escapeIdent(cur.id));
        break;
      }
      const classes = !structural && typeof cur.className === 'string'
        ? cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2)
        : [];
      if (classes.length > 0) {
        part += classes.map((c) => '.' + escapeIdent(c)).join('');
      }
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter((s) => s.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      const joined = parts.join(' > ');
      if (isUnique(joined)) return joined;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  };

  const REDACTED = '[REDACTED]';

  const redactNode = (node) => {
    for (const attr of node.attributes) attr.value = REDACTED;
    // Unconditional: a marked container of ordinary inputs has empty
    // textContent, and those inputs keep their values unless the subtree goes.
    node.textContent = REDACTED;
  };

  // Returns null when the element cannot be cloned and redacted, so callers
  // omit the snippet instead of falling back to the unsanitized live DOM.
  const sanitizedClone = (el) => {
    try {
      const clone = el.cloneNode(true);
      // Template fragments serialize into outerHTML but are outside the
      // element tree traversed below. Omit their inert content from picks.
      if (clone.localName === 'template') clone.content?.replaceChildren();
      for (const template of clone.querySelectorAll('template')) {
        template.content?.replaceChildren();
      }
      // A picked descendant of a marked container carries no marker itself, so
      // inherit the nearest one before redacting.
      if (el.closest(SENSITIVE)) {
        redactNode(clone);
      } else {
        for (const node of clone.querySelectorAll(SENSITIVE)) redactNode(node);
      }
      return clone;
    } catch {
      return null;
    }
  };

  const ensureOverlay = () => {
    if (overlay && overlay.isConnected) return;
    overlay = document.createElement('div');
    overlay.setAttribute(OVERLAY_ATTR, 'box');
    overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;background:rgba(37,99,235,0.12);box-sizing:border-box;display:none;';
    label = document.createElement('div');
    label.setAttribute(OVERLAY_ATTR, 'label');
    label.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#1e3a8a;color:#fff;font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;display:none;';
    (document.body || document.documentElement).appendChild(overlay);
    (document.body || document.documentElement).appendChild(label);
  };

  const hideOverlay = () => {
    if (overlay) overlay.style.display = 'none';
    if (label) label.style.display = 'none';
  };

  const targetAt = (x, y) => {
    const el = document.elementFromPoint(x, y);
    if (!el || (el.hasAttribute && el.hasAttribute(OVERLAY_ATTR))) return null;
    return el;
  };

  const onMouseMove = (event) => {
    if (!inspecting) return;
    const el = targetAt(event.clientX, event.clientY);
    if (!el) { hideOverlay(); return; }
    ensureOverlay();
    const r = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = r.left + 'px';
    overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';
    label.style.display = 'block';
    label.textContent = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
    label.style.left = Math.max(4, Math.min(window.innerWidth - 180, r.left)) + 'px';
    label.style.top = (r.top > 24 ? r.top - 22 : Math.min(window.innerHeight - 24, r.bottom + 4)) + 'px';
  };

  const setInspectMode = (enabled) => {
    inspecting = Boolean(enabled);
    if (!inspecting) {
      hideOverlay();
      document.documentElement.style.cursor = '';
    } else {
      document.documentElement.style.cursor = 'crosshair';
    }
  };

  const onClick = (event) => {
    if (!inspecting) return;
    const el = targetAt(event.clientX, event.clientY);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const r = el.getBoundingClientRect();
    const keepInspecting = Boolean(event.shiftKey);
    if (!keepInspecting) setInspectMode(false);
    const safeClone = sanitizedClone(el);
    post('element-picked', {
      url: window.location.href,
      selector: selectorFor(el),
      tagName: el.tagName.toLowerCase(),
      role: safeClone?.getAttribute('role') || undefined,
      accessibleName: safeClone ? clip(safeClone.getAttribute('aria-label') || safeClone.getAttribute('title') || '', 120) || undefined : undefined,
      textPreview: safeClone ? clip(safeClone.textContent || '', 200) : '',
      outerHtmlSnippet: safeClone ? clip(safeClone.outerHTML || '', 1500) : '',
      bounds: {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
      keepInspecting,
    });
  };

  const onKeyDown = (event) => {
    if (!inspecting) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setInspectMode(false);
      post('inspect-mode-changed', { enabled: false });
    }
  };

  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKeyDown, true);

  ${previewRequestDiagnostics}
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== HOST_ORIGIN) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.nonce !== NONCE) return;
    if (data.type === 'observe-requests' && event.ports?.length === 1) {
      observeRequests(event.ports[0]);
    } else if (data.type === 'set-inspect-mode') {
      setInspectMode(Boolean(data.payload && data.payload.enabled));
    } else if (data.type === 'check-ready') {
      post('bridge-ready', { href: window.location.href });
    }
  });

  const emitNav = () => {
    post('navigation-changed', { href: window.location.href });
  };
  for (const method of ['pushState', 'replaceState']) {
    const orig = history[method];
    if (typeof orig === 'function') {
      history[method] = function (...args) {
        const result = orig.apply(this, args);
        emitNav();
        return result;
      };
    }
  }
  window.addEventListener('popstate', emitNav);
  window.addEventListener('hashchange', emitNav);

  post('bridge-ready', { href: window.location.href });
})();`;
}

export function injectPreviewBridgeScript(
  html: string,
  hostOrigin: string,
  nonce: string,
): { html: string; scriptHash: string } {
  const script = buildPreviewBridgeScript(hostOrigin, nonce);
  const scriptHash = `sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}`;
  const tag = `<script data-qwen-preview-bridge>${script}</script>`;
  // Capture has to install before the page's own scripts run, so the script
  // goes first in <head>. Leading metas stay ahead of it: this script is ~10 kB,
  // and parsers only honour a charset meta in the first 1024 bytes.
  const insertion =
    /<head\b[^>]*>(\s*<meta[^>]*>)*/i.exec(html) ??
    /(?=<\/head>)/i.exec(html) ??
    /<body\b[^>]*>/i.exec(html);
  let offset = insertion ? insertion.index + insertion[0].length : html.length;
  // A meta policy only applies to subsequent elements. Keep it intact for
  // the app, and keep any charset declaration within the first 1024 bytes.
  if (insertion) {
    const leading = insertion[0];
    const policy = leading.search(
      /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy\b/i,
    );
    if (policy >= 0 && !/charset\s*=/i.test(leading.slice(policy))) {
      offset = insertion.index + policy;
    }
  }
  return { html: html.slice(0, offset) + tag + html.slice(offset), scriptHash };
}

function rewriteHeaderOrigin(
  value: string,
  fromOrigin: string,
  toOrigin: string,
): string {
  if (value === fromOrigin) return toOrigin;
  if (value.startsWith(`${fromOrigin}/`)) {
    return `${toOrigin}${value.slice(fromOrigin.length)}`;
  }
  return value;
}

function buildUpstreamHeaders(
  headers: IncomingHttpHeaders,
  proxyOrigin: string,
  target: ValidatedPreviewBridgeTarget,
  forceIdentityEncoding: boolean,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const lower = key.toLowerCase();
    // Never forward daemon auth headers or Web Shell cookies (cookies are
    // shared across ports on one hostname); rewrite host/origin/referer cleanly.
    if (
      lower === 'authorization' ||
      lower === 'proxy-authorization' ||
      lower === 'cookie'
    ) {
      continue;
    }
    if (lower === 'host') continue;
    if (lower === 'accept-encoding' && forceIdentityEncoding) continue;
    if (
      (lower === 'origin' || lower === 'referer') &&
      typeof rawValue === 'string'
    ) {
      out[key] = rewriteHeaderOrigin(rawValue, proxyOrigin, target.url.origin);
      continue;
    }
    out[key] = rawValue;
  }
  out['host'] = target.url.host;
  if (forceIdentityEncoding) {
    out['accept-encoding'] = 'identity';
  }
  return out;
}

function buildClientResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  proxyOrigin: string,
  target: ValidatedPreviewBridgeTarget,
  scriptHash?: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    // A preview must not set cookies on the proxy's shared localhost host.
    if (lower === 'set-cookie') continue;
    if (lower === 'x-frame-options') continue;
    if (lower === 'transfer-encoding') continue;
    if (lower === 'content-length' && scriptHash) continue;
    if (lower === 'content-encoding' && scriptHash) continue;
    if (lower === 'location' && typeof value === 'string') {
      out[key] = rewriteHeaderOrigin(value, target.url.origin, proxyOrigin);
      continue;
    }
    if (lower === 'content-security-policy') {
      const joined = Array.isArray(value) ? value.join('; ') : value;
      const rewritten = rewriteCspForPreviewBridge(joined, scriptHash);
      if (rewritten) out[key] = rewritten;
      continue;
    }
    out[key] = value;
  }
  out['origin-agent-cluster'] = '?1';
  out['referrer-policy'] = 'no-referrer';
  if (scriptHash) {
    out['cache-control'] = 'no-store';
  }
  return out;
}

function createBridgeProxyServer(
  target: ValidatedPreviewBridgeTarget,
  hostOrigin: string,
  nonce: string,
): Promise<PreviewBridgeEntry & { proxyOrigin: string }> {
  const isHttps = target.url.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;
  const sockets = new Set<Duplex>();
  const requests = new Set<ClientRequest>();
  let lastActivity = Date.now();
  const onActivity = () => {
    lastActivity = Date.now();
  };
  return new Promise((resolve, reject) => {
    let proxyOrigin = '';
    const server = createServer(
      (clientReq: IncomingMessage, clientRes: ServerResponse) => {
        onActivity();
        const method = clientReq.method ?? 'GET';
        const pathAndQuery = clientReq.url ?? '/';
        const headers = buildUpstreamHeaders(
          clientReq.headers,
          proxyOrigin,
          target,
          method === 'GET' || method === 'HEAD',
        );
        const upstreamReq = requestFn(
          {
            hostname: target.connectHost,
            port: target.connectPort,
            method,
            path: pathAndQuery,
            headers,
            ...(isHttps ? { rejectUnauthorized: false } : {}),
          },
          (upstreamRes) => {
            const status = upstreamRes.statusCode ?? 502;
            const contentType = String(
              upstreamRes.headers['content-type'] ?? '',
            );
            const contentEncoding = String(
              upstreamRes.headers['content-encoding'] ?? '',
            ).toLowerCase();
            const canInjectHtml =
              method !== 'HEAD' &&
              status !== 204 &&
              status !== 304 &&
              /\btext\/html\b/i.test(contentType) &&
              (!contentEncoding || contentEncoding === 'identity');

            const streamResponse = (prefix: Buffer[] = []) => {
              clientRes.writeHead(
                status,
                buildClientResponseHeaders(
                  upstreamRes.headers,
                  proxyOrigin,
                  target,
                ),
              );
              for (const buffered of prefix) clientRes.write(buffered);
              upstreamRes.pipe(clientRes);
            };
            if (!canInjectHtml) return streamResponse();

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const bufferHtml = (chunk: Buffer) => {
              totalBytes += chunk.length;
              chunks.push(chunk);
              if (totalBytes <= MAX_HTML_BUFFER_BYTES) return;

              // Once over budget, stream the rest with normal backpressure.
              upstreamRes.off('data', bufferHtml);
              streamResponse(chunks);
              chunks.length = 0;
            };
            upstreamRes.on('data', bufferHtml);
            upstreamRes.on('end', () => {
              if (clientRes.headersSent) return;
              const rawHtml = Buffer.concat(chunks).toString('utf8');
              const { html, scriptHash } = injectPreviewBridgeScript(
                rawHtml,
                hostOrigin,
                nonce,
              );
              const body = Buffer.from(html, 'utf8');
              const responseHeaders = buildClientResponseHeaders(
                upstreamRes.headers,
                proxyOrigin,
                target,
                scriptHash,
              );
              responseHeaders['content-length'] = String(body.length);
              clientRes.writeHead(status, responseHeaders);
              clientRes.end(body);
            });

            upstreamRes.on('error', () => {
              if (!clientRes.headersSent) {
                clientRes.writeHead(502, { 'content-type': 'text/plain' });
              }
              clientRes.end('Upstream preview error');
            });
          },
        );

        upstreamReq.on('error', () => {
          if (!clientRes.headersSent) {
            clientRes.writeHead(502, { 'content-type': 'text/plain' });
          }
          clientRes.end('Could not reach local development server');
        });

        requests.add(upstreamReq);
        upstreamReq.on('close', () => requests.delete(upstreamReq));
        // The response's 'close' fires early only when the client goes away;
        // the request's fires as soon as a bodyless request is consumed.
        clientRes.on('close', () => {
          if (!clientRes.writableEnded) upstreamReq.destroy();
        });

        clientReq.pipe(upstreamReq);
      },
    );

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    server.on('upgrade', (req, clientSocket, head) => {
      onActivity();
      // Let Node parse the handshake so only frames, never unfiltered
      // response headers, flow through the raw tunnel.
      const upgrade = requestFn({
        hostname: target.connectHost,
        port: target.connectPort,
        method: req.method,
        path: req.url,
        headers: buildUpstreamHeaders(req.headers, proxyOrigin, target, false),
        agent: false,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      });
      requests.add(upgrade);
      upgrade.once('close', () => requests.delete(upgrade));
      upgrade.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upgrade.destroy());
      clientSocket.once('close', () => upgrade.destroy());
      upgrade.once('response', (res) => {
        // A rejected upgrade has no tunnel. Return the status without cookies.
        clientSocket.end(
          `HTTP/1.1 ${res.statusCode ?? 502} Upgrade rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
        res.destroy();
      });
      upgrade.once('upgrade', (res, upstreamSocket, upstreamHead) => {
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        sockets.add(upstreamSocket);
        upstreamSocket.once('close', () => {
          sockets.delete(upstreamSocket);
          clientSocket.destroy();
        });
        upstreamSocket.on('error', () => clientSocket.destroy());
        clientSocket.once('close', () => upstreamSocket.destroy());
        const lines = ['HTTP/1.1 101 Switching Protocols'];
        for (const [name, values] of Object.entries(res.headersDistinct)) {
          if (name === 'set-cookie') continue;
          for (const value of values ?? []) lines.push(`${name}: ${value}`);
        }
        clientSocket.write(lines.join('\r\n') + '\r\n\r\n', 'latin1');
        if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        // An actively used HMR connection can run for hours without a single
        // HTTP request, so proxied frames must count as activity too.
        clientSocket.on('data', onActivity);
        upstreamSocket.on('data', onActivity);
      });
      upgrade.end();
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      server.unref();
      const port = (server.address() as { port: number }).port;
      proxyOrigin = `http://localhost:${port}`;
      onActivity();
      resolve({
        proxyOrigin,
        get lastActivity() {
          return lastActivity;
        },
        close() {
          server.close();
          for (const socket of sockets) socket.destroy();
          for (const request of requests) request.destroy();
          server.closeAllConnections();
        },
      });
    });
  });
}

export function mountPreviewBridge(
  app: Application,
  options: { getDaemonPort: () => number },
): () => void {
  const bridges = new Map<string, PreviewBridgeEntry>();
  let closed = false;

  const disposeEntry = (id: string) => {
    const entry = bridges.get(id);
    if (!entry) return;
    bridges.delete(id);
    entry.close();
  };

  const evictStale = () => {
    const now = Date.now();
    for (const [id, entry] of bridges) {
      if (now - entry.lastActivity >= IDLE_TTL_MS) {
        disposeEntry(id);
      }
    }
  };

  const enforceBridgeCapacity = () => {
    evictStale();
    if (bridges.size < MAX_ACTIVE_BRIDGES) return;
    const [oldest] = [...bridges].reduce((a, b) =>
      a[1].lastActivity <= b[1].lastActivity ? a : b,
    );
    disposeEntry(oldest);
  };

  const cleanupTimer = setInterval(evictStale, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  app.post(
    '/api/preview-bridge/sessions',
    async (req: Request, res: Response) => {
      if (closed) {
        res.status(503).json({ error: 'Preview bridge is closed.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const validated = validatePreviewBridgeTarget(
        body['targetUrl'],
        options.getDaemonPort(),
      );
      if ('error' in validated) {
        res.status(400).json({ error: validated.error });
        return;
      }

      const fallbackHostOrigin = req.headers.host
        ? `http://${req.headers.host}`
        : undefined;
      const hostOrigin =
        parseBridgeHostOrigin(body['hostOrigin']) ??
        parseBridgeHostOrigin(req.headers.origin) ??
        parseBridgeHostOrigin(fallbackHostOrigin);
      if (!hostOrigin) {
        res.status(400).json({ error: 'A valid hostOrigin is required.' });
        return;
      }

      const bridgeId = randomUUID();
      const nonce = randomBytes(16).toString('hex');
      try {
        const entry = await createBridgeProxyServer(
          validated,
          hostOrigin,
          nonce,
        );
        // A cancelled POST never receives the id needed to release this proxy.
        if (closed || res.destroyed) {
          entry.close();
          if (!res.destroyed)
            res.status(503).json({ error: 'Preview bridge is closed.' });
          return;
        }
        // Enforce the cap after the await so concurrent starts cannot race it.
        enforceBridgeCapacity();
        bridges.set(bridgeId, entry);
        const { proxyOrigin } = entry;
        const { pathname, search, hash } = validated.url;
        // A path beginning with // must not replace the proxy authority.
        const proxyUrl = proxyOrigin + pathname + search + hash;

        res.status(201).json({
          bridgeId,
          proxyUrl,
          proxyOrigin,
          nonce,
          expiresAt: entry.lastActivity + IDLE_TTL_MS,
        });
      } catch (error) {
        res.status(500).json({
          error:
            error instanceof Error
              ? error.message
              : 'Failed to start preview bridge.',
        });
      }
    },
  );

  app.delete(
    '/api/preview-bridge/sessions/:bridgeId',
    (req: Request, res: Response) => {
      const rawId = req.params['bridgeId'];
      const bridgeId = Array.isArray(rawId) ? rawId[0] : rawId;
      if (bridgeId) disposeEntry(bridgeId);
      res.status(204).end();
    },
  );

  return () => {
    closed = true;
    clearInterval(cleanupTimer);
    for (const id of [...bridges.keys()]) {
      disposeEntry(id);
    }
  };
}
