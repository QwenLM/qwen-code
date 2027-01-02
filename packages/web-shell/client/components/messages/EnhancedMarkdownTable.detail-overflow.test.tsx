// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

afterEach(() => {
  while (mountedRoots.length > 0) {
    const root = mountedRoots.pop();
    act(() => {
      root?.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function renderTable(children: ReactNode): {
  container: HTMLDivElement;
  portalRoot: HTMLDivElement;
} {
  const host = document.createElement('div');
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  host.append(container, portalRoot);
  document.body.appendChild(host);
  const root = createRoot(container);
  mountedRoots.push(root);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function click(element: Element) {
  act(() => {
    (element as HTMLElement).click();
  });
}

function textButton(root: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((btn) => btn.textContent?.trim() === label);
  if (!found) {
    throw new Error(`Button "${label}" not found`);
  }
  return found;
}

function detailColumnCheckbox(portalRoot: ParentNode): HTMLButtonElement {
  const labels = Array.from(
    portalRoot.querySelectorAll<HTMLLabelElement>('label'),
  ).filter((label) => label.textContent === 'Note');
  const detailLabel = labels[1];
  expect(detailLabel).toBeDefined();
  const checkbox = document.getElementById(detailLabel!.htmlFor);
  expect(checkbox).not.toBeNull();
  return checkbox as HTMLButtonElement;
}

describe('row detail overflow measurement on detail column changes', () => {
  it('re-measures detail overflow when detail columns change for the open row', () => {
    const originalScroll = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'scrollHeight',
    );
    const originalClient = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'clientHeight',
    );
    Object.defineProperty(Element.prototype, 'scrollHeight', {
      configurable: true,
      get(this: Element) {
        return (this as HTMLElement).dataset?.overflowTooltip === 'detail-value'
          ? 120
          : 0;
      },
    });
    Object.defineProperty(Element.prototype, 'clientHeight', {
      configurable: true,
      get(this: Element) {
        return (this as HTMLElement).dataset?.overflowTooltip === 'detail-value'
          ? 24
          : 0;
      },
    });
    try {
      const { container, portalRoot } = renderTable([
        <thead key="h">
          <tr>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="b">
          <tr>
            <td>Short note</td>
          </tr>
        </tbody>,
      ]);

      click(textButton(container, 'Custom columns'));
      click(detailColumnCheckbox(portalRoot));
      click(
        container.querySelector('button[aria-label="View details for row 1"]')!,
      );
      expect(container.textContent).not.toContain('Expand text');

      click(detailColumnCheckbox(portalRoot));
      expect(textButton(container, 'Expand text')).toBeDefined();
    } finally {
      if (originalScroll) {
        Object.defineProperty(
          Element.prototype,
          'scrollHeight',
          originalScroll,
        );
      }
      if (originalClient) {
        Object.defineProperty(
          Element.prototype,
          'clientHeight',
          originalClient,
        );
      }
    }
  });
});
