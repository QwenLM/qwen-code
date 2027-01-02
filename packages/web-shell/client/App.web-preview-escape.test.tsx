// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PREVIEW_BRIDGE_CHANNEL } from './components/preview/preview-bridge';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
} from './test/app-fixture';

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

  it('cancels armed Inspect before leaving docked fullscreen', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(min-width: 1001px)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    mockWorkspace.baseUrl = 'http://127.0.0.1:49152';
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
        )!.set!.call(address, 'http://localhost:4000/');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        address
          .closest('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      await flush();

      const panel = () =>
        document.querySelector<HTMLElement>('[data-web-shell-web-preview]')!;
      const inspectButton = () =>
        Array.from(panel().querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Inspect',
        )!;
      expect(inspectButton().disabled).toBe(false);
      await act(async () => {
        inspectButton().click();
        await Promise.resolve();
      });
      await flush();
      const frame = panel().querySelector<HTMLIFrameElement>(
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
        await Promise.resolve();
      });
      await flush();
      expect(inspectButton().getAttribute('aria-pressed')).toBe('true');

      const fullscreen = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Fullscreen"]',
      )!;
      expect(fullscreen).not.toBeNull();
      await act(async () => {
        fullscreen.click();
      });
      await flush();
      expect(
        document.querySelector('button[aria-label="Exit fullscreen"]'),
      ).not.toBeNull();

      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        panel().dispatchEvent(event);
        await Promise.resolve();
      });
      await flush();
      expect(event.defaultPrevented).toBe(true);
      expect(inspectButton().getAttribute('aria-pressed')).toBe('false');
      expect(
        document.querySelector('button[aria-label="Exit fullscreen"]'),
      ).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
