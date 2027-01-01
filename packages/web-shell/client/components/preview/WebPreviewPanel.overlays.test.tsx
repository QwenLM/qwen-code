// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import { WebPreviewPanel } from './WebPreviewPanel';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:49152',
    token: 'daemon-token',
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const added: HTMLElement[] = [];

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  for (const node of added) node.remove();
  added.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function findButton(label: string, scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
}

function mockBridgeFetch() {
  let sessions = 0;
  const fetchMock = vi
    .fn()
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(input).endsWith('/api/preview-bridge/sessions') &&
        init?.method === 'POST'
      ) {
        sessions += 1;
        const port = 55100 + sessions;
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            bridgeId: `bridge-${sessions}`,
            proxyUrl: `http://localhost:${port}/`,
            proxyOrigin: `http://localhost:${port}`,
            nonce: `nonce-${sessions}`,
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 204 });
    });
  vi.stubGlobal('fetch', fetchMock);
}

async function dispatchBridgeMessage(
  contentWindow: unknown,
  type: string,
  payload: unknown,
) {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'http://localhost:55101',
        source: contentWindow as MessageEventSource,
        data: {
          channel: PREVIEW_BRIDGE_CHANNEL,
          nonce: 'nonce-1',
          type,
          payload,
        },
      }),
    );
  });
}

async function mountInspecting({
  portalRoot = null,
  extra,
}: {
  portalRoot?: HTMLElement | null;
  extra?: ReactNode;
} = {}) {
  mockBridgeFetch();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const content = (
    <I18nProvider language="en">
      <WebPreviewPanel
        state={{ url: 'http://localhost:4000', viewport: 'desktop' }}
        onChange={() => {}}
        onAddSelection={() => true}
        onInsertContext={vi.fn()}
      />
      {extra}
    </I18nProvider>
  );
  await act(async () => {
    root!.render(
      portalRoot ? (
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      ),
    );
  });
  await act(async () => {
    findButton('Inspect', container!)!.click();
  });
  const contentWindow = { postMessage: vi.fn() };
  Object.defineProperty(container.querySelector('iframe')!, 'contentWindow', {
    value: contentWindow,
    configurable: true,
  });
  await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
    href: 'http://localhost:55101/',
  });
}

function pressEscape(target: EventTarget, composed = false) {
  return act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed,
        cancelable: true,
      }),
    );
  });
}

function AlertDialogHost() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open alert dialog
      </button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogTitle>Confirm</AlertDialogTitle>
          <AlertDialogDescription>Body</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function SelectHost() {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open select
      </button>
      <Select
        open={open}
        onOpenChange={setOpen}
        value={value}
        onValueChange={setValue}
      >
        <SelectTrigger aria-label="Overlay select">
          <SelectValue placeholder="Pick" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="one">One</SelectItem>
        </SelectContent>
      </Select>
    </>
  );
}

function DropdownHost() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dropdown
      </button>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button">Overlay menu</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>One</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

async function expectOverlayDismissedBeforeInspect(
  openLabel: string,
  slot: string,
) {
  await act(async () => {
    findButton(openLabel)!.click();
  });
  const overlay = document.querySelector<HTMLElement>(
    `[data-slot="${slot}"][data-state="open"]`,
  );
  expect(overlay).not.toBeNull();
  await pressEscape(overlay!);
  expect(document.querySelector(`[data-slot="${slot}"]`)).toBeNull();
  expect(findButton('Inspect', container!)!.getAttribute('aria-pressed')).toBe(
    'true',
  );
  await pressEscape(document.body);
  expect(findButton('Inspect', container!)!.getAttribute('aria-pressed')).toBe(
    'false',
  );
}

describe('WebPreviewPanel overlay Escape ordering', () => {
  it('closes an open popover portaled in a shadow root before cancelling inspection', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    added.push(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadow.append(portalRoot);
    await mountInspecting({ portalRoot });
    const trigger = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) =>
      button.getAttribute('aria-label')?.startsWith('Viewport'),
    )!;
    await act(async () => {
      trigger.click();
    });
    const popover = portalRoot.querySelector<HTMLElement>(
      '[data-slot="popover-content"][data-state="open"]',
    );
    expect(popover).not.toBeNull();
    const popoverButton = popover!.querySelector<HTMLButtonElement>('button')!;
    await pressEscape(popoverButton, true);
    expect(
      portalRoot.querySelector('[data-slot="popover-content"]'),
    ).toBeNull();
    expect(
      findButton('Inspect', container!)!.getAttribute('aria-pressed'),
    ).toBe('true');
    await pressEscape(document.body);
    expect(
      findButton('Inspect', container!)!.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('cancels inspection when only a closed popover content remains mounted', async () => {
    await mountInspecting();
    const closed = document.createElement('div');
    closed.dataset['slot'] = 'popover-content';
    closed.dataset['state'] = 'closed';
    document.body.append(closed);
    added.push(closed);
    await pressEscape(document.body);
    expect(
      findButton('Inspect', container!)!.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('closes an open AlertDialog before cancelling inspection', async () => {
    await mountInspecting({ extra: <AlertDialogHost /> });
    await expectOverlayDismissedBeforeInspect(
      'Open alert dialog',
      'alert-dialog-content',
    );
  });

  it('closes an open Select before cancelling inspection', async () => {
    await mountInspecting({ extra: <SelectHost /> });
    await expectOverlayDismissedBeforeInspect('Open select', 'select-content');
  });

  it('closes an open DropdownMenu before cancelling inspection', async () => {
    await mountInspecting({ extra: <DropdownHost /> });
    await expectOverlayDismissedBeforeInspect(
      'Open dropdown',
      'dropdown-menu-content',
    );
  });
});
