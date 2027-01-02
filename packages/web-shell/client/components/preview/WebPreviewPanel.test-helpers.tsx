// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import { WebPreviewPanel } from './WebPreviewPanel';
import type { AddPreviewSelection } from './WebPreviewSelection';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:49152',
    token: 'daemon-token',
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

export type TauriWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: (
        command: string,
        args?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
  };
};

export let root: Root | undefined;
export let container: HTMLDivElement | undefined;

export const addSelection = vi.fn<AddPreviewSelection>(() => true);

export function renderPanel(
  url: string,
  onInsertContext?: (text: string) => void,
) {
  return (
    <I18nProvider language="en">
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={() => {}}
        onAddSelection={onInsertContext && addSelection}
        onInsertContext={onInsertContext}
      />
    </I18nProvider>
  );
}

export function renderPanelWithViewport(
  url: string,
  viewport: import('./web-preview').WebPreviewState['viewport'],
) {
  return (
    <I18nProvider language="en">
      <WebPreviewPanel state={{ url, viewport }} onChange={() => {}} />
    </I18nProvider>
  );
}

export function renderPanelWithSelection(url: string) {
  return (
    <I18nProvider language="en">
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={() => {}}
        onAddSelection={addSelection}
      />
    </I18nProvider>
  );
}

export function cleanupPanel() {
  addSelection.mockClear();
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  delete (window as TauriWindow).__TAURI__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

export let sessions = 0;

function bridgeSession(id: number) {
  const proxyOrigin = `http://localhost:${55100 + id}`;
  return {
    bridgeId: `bridge-${id}`,
    proxyUrl: `${proxyOrigin}/`,
    proxyOrigin,
    nonce: `nonce-${id}`,
  };
}

export function mockBridgeFetch() {
  sessions = 0;
  const fetchMock = vi
    .fn()
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url.endsWith('/api/preview-bridge/sessions') &&
        init?.method === 'POST'
      ) {
        sessions += 1;
        const session = bridgeSession(sessions);
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => session,
        });
      }
      return Promise.resolve({ ok: true, status: 204 });
    });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

export function findButton(label: string) {
  return Array.from(container!.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(label),
  );
}

export function createPanelRoot() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  return root;
}

export async function mountPanel(
  url: string,
  onInsertContext?: (text: string) => void,
) {
  createPanelRoot();
  await act(async () => {
    root!.render(renderPanel(url, onInsertContext));
  });
}

export function unmountPanel() {
  act(() => root?.unmount());
  root = undefined;
}

export function mountedIframe() {
  return container!.querySelector('iframe')!;
}

export function fakeBridgeWindow(contentWindow = { postMessage: vi.fn() }) {
  Object.defineProperty(mountedIframe(), 'contentWindow', {
    value: contentWindow,
    configurable: true,
  });
  return contentWindow;
}

export async function openBridge(button: 'Inspect' | 'Console') {
  mockBridgeFetch();
  const onInsertContext = vi.fn();
  await mountPanel('http://localhost:4000', onInsertContext);
  await act(async () => {
    findButton(button)!.click();
  });
  const contentWindow = fakeBridgeWindow();
  await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
    href: 'http://localhost:55101/',
  });
  return { onInsertContext, contentWindow };
}

export async function dispatchBridgeMessage(
  contentWindow: ReturnType<typeof fakeBridgeWindow>,
  type: string,
  payload: unknown,
) {
  const { proxyOrigin, nonce } = bridgeSession(sessions);
  fakeBridgeWindow(contentWindow);
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: proxyOrigin,
        source: mountedIframe().contentWindow,
        data: {
          channel: PREVIEW_BRIDGE_CHANNEL,
          nonce,
          type,
          payload,
        },
      }),
    );
  });
}

export const selectionSummary = '[data-web-shell-preview-selection] summary';
export const PICKED_ELEMENT = {
  url: 'http://localhost:55101/home',
  selector: '#cta-btn',
  tagName: 'button',
  textPreview: 'Submit',
  outerHtmlSnippet: '<button id="cta-btn">Submit</button>',
  bounds: { x: 1, y: 2, width: 80, height: 32 },
  keepInspecting: true,
};

export function externalLinkHref() {
  return container!
    .querySelector<HTMLAnchorElement>('a[target="_blank"]')!
    .getAttribute('href');
}
