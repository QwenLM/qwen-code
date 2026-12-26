// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { flush, renderApp } from './test/app-fixture';

describe('App page panel registry integration', () => {
  it('keeps ChannelsHubPage inside the plugin ShadowRoot without remounting when switching to Activity logs', async () => {
    const { container } = renderApp({
      shadowDom: {
        plugins: true,
        portals: false,
      },
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();
    const shadowHostBefore = panel!.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="plugins"]',
    );
    expect(shadowHostBefore).not.toBeNull();
    expect(shadowHostBefore!.shadowRoot).not.toBeNull();
    const hubBefore = shadowHostBefore!.shadowRoot!.querySelector(
      '[data-testid="channels-hub-page"]',
    );
    expect(panel!.getAttribute('aria-label')).toBe('Settings');
    expect(hubBefore).not.toBeNull();
    expect(
      panel!.querySelector('[data-testid="channels-hub-page"]'),
    ).toBeNull();

    const logsTab =
      shadowHostBefore!.shadowRoot!.querySelector<HTMLButtonElement>(
        '[role="tab"][id*="logs"], [role="tab"]:nth-of-type(2)',
      );
    expect(logsTab).not.toBeNull();
    expect(logsTab!.textContent).toBe('Activity logs');

    await act(async () => {
      logsTab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      logsTab!.click();
      await Promise.resolve();
    });
    await flush();

    const shadowHostAfter = panel!.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="plugins"]',
    );
    expect(shadowHostAfter).toBe(shadowHostBefore);
    expect(shadowHostAfter!.shadowRoot).not.toBeNull();
    const hubAfter = shadowHostAfter!.shadowRoot!.querySelector(
      '[data-testid="channels-hub-page"]',
    );
    expect(panel!.getAttribute('aria-label')).toBe('Activity logs');
    expect(hubAfter).toBe(hubBefore);
    expect(hubAfter!.isConnected).toBe(true);
    expect(
      shadowHostAfter!.shadowRoot!.querySelector(
        '[data-testid="channel-events-page"]',
      ),
    ).not.toBeNull();
    expect(
      panel!.querySelector('[data-testid="channel-events-page"]'),
    ).toBeNull();
  });

  it('hydrates /channel-events inside the plugin ShadowRoot on cold navigation', async () => {
    window.history.replaceState(null, '', '/channel-events');
    try {
      const { container } = renderApp(
        {
          sidebar: { primaryNav: { items: ['channels'] } },
          shadowDom: {
            plugins: true,
            portals: false,
          },
        },
        undefined,
        true,
        true,
      );
      await flush();

      const panel = container.querySelector('[data-testid="inline-panel"]');
      expect(panel).not.toBeNull();
      const shadowHost = panel!.querySelector<HTMLElement>(
        '[data-web-shell-shadow-host="plugins"]',
      );
      expect(panel!.getAttribute('aria-label')).toBe('Activity logs');
      expect(shadowHost).not.toBeNull();
      expect(shadowHost!.shadowRoot).not.toBeNull();
      expect(
        shadowHost!.shadowRoot!.querySelector(
          '[data-testid="channel-events-page"]',
        ),
      ).not.toBeNull();
      expect(
        panel!.querySelector('[data-testid="channel-events-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('keeps non-plugin panels like /settings outside the plugin ShadowRoot', async () => {
    window.history.replaceState(null, '', '/settings');
    try {
      const { container } = renderApp(
        {
          shadowDom: {
            plugins: true,
            portals: false,
          },
        },
        undefined,
        true,
        true,
      );
      await flush();

      const panel = container.querySelector('[data-testid="inline-panel"]');
      expect(panel).not.toBeNull();
      expect(panel!.getAttribute('aria-label')).toBe('Settings');
      expect(
        panel!.querySelector('[data-web-shell-shadow-host="plugins"]'),
      ).toBeNull();
      expect(
        panel!.querySelector('[data-testid="settings-message"]'),
      ).not.toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
