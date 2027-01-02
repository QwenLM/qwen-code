// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
} from './test/app-fixture';
import { PREVIEW_BRIDGE_CHANNEL } from './components/preview/preview-bridge';

describe('web preview drawer Escape ordering', () => {
  it('clears an address draft before dismissing the floating drawer', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const { container } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="right-panel-open-web-preview"]',
        )
        ?.click();
    });
    await flush();

    const address = document.querySelector<HTMLInputElement>(
      '[data-web-shell-web-preview] input',
    )!;
    expect(address).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'localhost:5000');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(address.dataset.webPreviewDraft).toBe('true');
    const draftEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      address.dispatchEvent(draftEscape);
      await Promise.resolve();
    });
    await flush();
    expect(draftEscape.defaultPrevented).toBe(true);
    expect(address.value).toBe('');
    expect(address.dataset.webPreviewDraft).toBe('false');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-web-shell-web-preview]'),
    ).not.toBeNull();

    await act(async () => {
      address.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });

  it('keeps the floating drawer open and preserves the review request when Escape is pressed in the request textarea', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.baseUrl = 'http://127.0.0.1:49152';
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    const fetchMock = vi
      .fn()
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        if (
          String(input).endsWith('/api/preview-bridge/sessions') &&
          init?.method === 'POST'
        ) {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              bridgeId: 'bridge-1',
              proxyUrl: 'http://localhost:55101/',
              proxyOrigin: 'http://localhost:55101',
              nonce: 'nonce-1',
            }),
          });
        }
        return Promise.resolve({ ok: true, status: 204 });
      });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    try {
      await flush();
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click();
      });
      await flush();
      act(() => {
        document
          .querySelector<HTMLButtonElement>(
            '[data-testid="right-panel-open-web-preview"]',
          )
          ?.click();
      });
      await flush();
      const address = document.querySelector<HTMLInputElement>(
        '[data-web-shell-web-preview] input',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'localhost:4000');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const form = address.closest('form')!;
      await act(async () => {
        form.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      await flush();
      const inspectButton = () =>
        Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            '[data-web-shell-web-preview] button',
          ),
        ).find((button) => button.textContent?.trim() === 'Inspect')!;
      await vi.waitFor(() => expect(inspectButton().disabled).toBe(false));
      await act(async () => {
        inspectButton().click();
        await Promise.resolve();
      });
      await flush();
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/preview-bridge/sessions'),
        expect.objectContaining({ method: 'POST' }),
      );
      await vi.waitFor(() => {
        expect(
          document
            .querySelector<HTMLIFrameElement>(
              'iframe[title="Web preview frame"]',
            )
            ?.getAttribute('src'),
        ).toBe('http://localhost:55101/');
      });
      const frame = document.querySelector<HTMLIFrameElement>(
        'iframe[title="Web preview frame"]',
      )!;
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'http://localhost:55101',
            source: frame.contentWindow,
            data: {
              channel: PREVIEW_BRIDGE_CHANNEL,
              nonce: 'nonce-1',
              type: 'bridge-ready',
              payload: { href: 'http://localhost:55101/' },
            },
          }),
        );
      });
      await flush();
      expect(inspectButton().getAttribute('aria-pressed')).toBe('true');
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'http://localhost:55101',
            source: frame.contentWindow,
            data: {
              channel: PREVIEW_BRIDGE_CHANNEL,
              nonce: 'nonce-1',
              type: 'element-picked',
              payload: {
                url: 'http://localhost:4000/',
                selector: '#submit',
                tagName: 'button',
                textPreview: 'Submit',
                outerHtmlSnippet: '<button id="submit">Submit</button>',
                bounds: { x: 1, y: 2, width: 80, height: 32 },
                keepInspecting: false,
              },
            },
          }),
        );
      });
      await flush();
      const review = document.querySelector<HTMLElement>(
        '[data-web-shell-preview-selection]',
      )!;
      expect(review).not.toBeNull();
      const request = review.querySelector<HTMLTextAreaElement>('textarea')!;
      expect(request).not.toBeNull();
      expect(request.dataset.webPreviewDraft).toBe('false');
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(request, 'make the header green');
        request.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(request.value).toBe('make the header green');
      expect(request.dataset.webPreviewDraft).toBe('true');

      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        request.dispatchEvent(escape);
        await Promise.resolve();
      });
      await flush();
      expect(escape.defaultPrevented).toBe(true);
      expect(
        document.querySelector('aside[aria-label="Right panel"]'),
      ).not.toBeNull();
      const reviewAfter = document.querySelector<HTMLElement>(
        '[data-web-shell-preview-selection]',
      );
      expect(reviewAfter).not.toBeNull();
      expect(
        reviewAfter?.querySelector<HTMLTextAreaElement>('textarea')?.value,
      ).toBe('make the header green');
      expect(reviewAfter?.querySelector('summary')?.textContent).toContain(
        'Submit',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
