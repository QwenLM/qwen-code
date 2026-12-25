/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Page } from '@playwright/test';

export async function installGeneratedUiPolicyStream(
  page: Page,
): Promise<void> {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
    (
      window as Window & { __revokeGeneratedUiPolicy?: () => void }
    ).__revokeGeneratedUiPolicy = () => {
      for (const ctrl of controllers) {
        try {
          ctrl.enqueue(encoder.encode('event: revoked\ndata: {}\n\n'));
          ctrl.close();
        } catch {
          // Stream already closed.
        }
      }
      controllers.clear();
    };
    window.fetch = (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes('/generated-ui/events')) {
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            controllers.add(ctrl);
            ctrl.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
            init?.signal?.addEventListener(
              'abort',
              () => {
                controllers.delete(ctrl);
                try {
                  ctrl.close();
                } catch {
                  // Stream already closed.
                }
              },
              { once: true },
            );
          },
          cancel() {
            // Cleaned up via abort.
          },
        });
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          }),
        );
      }
      return originalFetch(input, init);
    };
  });
}
