/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const previewRequestDiagnostics = String.raw`
  let stopRequests;
  const observeRequests = (port) => {
    stopRequests?.();
    const original = window.fetch;
    let remaining = 50;
    const stop = () => {
      if (!remaining) return;
      remaining = 0;
      window.removeEventListener('pagehide', stop);
      if (window.fetch === wrapped) window.fetch = original;
      port.close();
      stopRequests = undefined;
    };
    const report = (method, start) => (response) => {
      try {
        if (remaining && response.type === 'basic' && !response.redirected &&
            response.status >= 400 && response.status <= 599) {
          const url = new URL(response.url);
          if (url.origin === location.origin && url.protocol === 'http:') {
            const depth = Math.min(6, Math.max(1, url.pathname.split('/').filter(Boolean).length));
            port.postMessage({ method, status: response.status,
              ms: Math.round(performance.now() - start), path: '/*'.repeat(depth) });
            if (remaining === 1) stop();
            else remaining--;
          }
        }
      } catch {}
      return response;
    };
    function wrapped(...args) {
      const start = performance.now();
      const result = original.apply(this, args);
      try {
        const [path, init] = args;
        if (!remaining || typeof path !== 'string' || !/^\/(?![\/\\])/.test(path) ||
            /[\t\r\n]/.test(path) || new URL(document.baseURI).origin !== location.origin) return result;
        // Do not re-invoke an application getter or coerce a custom method.
        const descriptor = init == null ? undefined : Object.getOwnPropertyDescriptor(init, 'method');
        if (descriptor ? !('value' in descriptor) : init != null && 'method' in init) return result;
        const method = descriptor?.value === undefined ? 'GET' : descriptor.value;
        if (typeof method === 'string') {
          const normalized = /^(DELETE|GET|HEAD|OPTIONS|POST|PUT)$/i.test(method)
            ? method.toUpperCase()
            : method;
          if (/^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH)$/.test(normalized)) {
            return result.then(report(normalized, start));
          }
        }
      } catch {}
      return result;
    }
    if (typeof original !== 'function') return port.close();
    try { window.fetch = wrapped; } catch {}
    if (window.fetch !== wrapped) return port.close();
    stopRequests = stop;
    window.addEventListener('pagehide', stop);
    port.onmessage = stop;
    port.postMessage('ready');
  };
`;
