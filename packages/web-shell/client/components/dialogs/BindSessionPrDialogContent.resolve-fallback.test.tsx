// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { BindSessionPrDialog } from './BindSessionPrDialogContent';

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
}

describe('BindSessionPrDialog resolve fallback', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portal.remove();
  });

  it('clears resolving after an unsupported resolve falls back with no list adapter', async () => {
    const resolvePullRequest = vi
      .fn()
      .mockRejectedValue({ status: 404, body: { code: 'not_found' } });
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <BindSessionPrDialog
              workspaceCwd="/repo"
              busy={false}
              adapter={{ resolvePullRequest }}
              onSubmit={vi.fn()}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const input = portal.querySelector<HTMLInputElement>(
      'input[aria-label="Bind PR"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, '42');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = () =>
      portal.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submit().click();
      await Promise.resolve();
    });

    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load the PR list',
    );
    expect(input.disabled).toBe(false);
    expect(submit().disabled).toBe(false);

    await act(async () => {
      submit().click();
      await Promise.resolve();
    });
    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load the PR list',
    );
    expect(input.disabled).toBe(false);
  });
});
