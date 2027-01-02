// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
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
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import {
  delegateOverlayEscape,
  overlayStack,
  useOverlayLayer,
} from '../overlays/overlay-stack';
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
  overlayStack.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function findButton(label: string, scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
}

function inspectPressed() {
  return findButton('Inspect', container!)!.getAttribute('aria-pressed');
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

function DrawerSurfaceHost({ children }: { children: ReactNode }) {
  const [closed, setClosed] = useState(false);
  useOverlayLayer({ band: 'drawer' });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      delegateOverlayEscape(event);
      if (!event.defaultPrevented) setClosed(true);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
  if (closed) return <div data-drawer-closed="true" />;
  return (
    <div data-slot="drawer-content" data-state="open">
      {children}
    </div>
  );
}

async function mountInspecting({
  portalRoot = null,
  extra,
  insideDrawer = false,
}: {
  portalRoot?: HTMLElement | null;
  extra?: ReactNode;
  insideDrawer?: boolean;
} = {}) {
  mockBridgeFetch();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const panel = (
    <WebPreviewPanel
      state={{ url: 'http://localhost:4000', viewport: 'desktop' }}
      onChange={() => {}}
      onInsertContext={vi.fn()}
    />
  );
  const content = (
    <I18nProvider language="en">
      {insideDrawer ? <DrawerSurfaceHost>{panel}</DrawerSurfaceHost> : panel}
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

async function pressEscape(target: EventTarget, composed = false) {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    composed,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
  return event;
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

function TooltipHost() {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider delayDuration={0}>
      <button type="button" onClick={() => setOpen(true)}>
        Open tooltip
      </button>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button type="button">Tooltip target</button>
        </TooltipTrigger>
        <TooltipContent>Helpful hint</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function EditableClosers() {
  const [closes, setCloses] = useState(0);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    setCloses((count) => count + 1);
  };
  return (
    <>
      <div className="cm-editor">
        <div
          className="cm-content"
          contentEditable
          suppressContentEditableWarning
          tabIndex={0}
          onKeyDown={onKeyDown}
        >
          Composer draft
        </div>
      </div>
      <div data-keyboard-scope onKeyDown={onKeyDown}>
        <button type="button">Scoped action</button>
      </div>
      <output data-testid="editable-closes">{closes}</output>
    </>
  );
}

function BubbleCloserHost() {
  const [closes, setCloses] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = buttonRef.current;
    if (!button) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setCloses((count) => count + 1);
    };
    button.addEventListener('keydown', onKeyDown);
    return () => button.removeEventListener('keydown', onKeyDown);
  }, []);
  return (
    <>
      <button ref={buttonRef} type="button">
        Bubble closer
      </button>
      <div role="alertdialog" aria-label="Pending approval">
        <button
          type="button"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            setCloses((count) => count + 1);
          }}
        >
          Reject approval
        </button>
      </div>
      <output data-testid="bubble-closes">{closes}</output>
    </>
  );
}

function OverlayLayerHost({ onEscape }: { onEscape: () => void }) {
  useOverlayLayer({
    id: 'preview-escape-test-overlay',
    band: 'modal',
    onEscape,
  });
  return (
    <div role="dialog" aria-label="Fullscreen artifact panel">
      <button type="button">Fullscreen action</button>
    </div>
  );
}

function LockedModalHost({ onEscape }: { onEscape: () => void }) {
  useOverlayLayer({
    band: 'modal',
    dismissOnEscape: false,
    onEscape,
  });
  return (
    <div role="dialog" aria-modal="true" aria-label="Locked dialog">
      <button type="button">Locked dialog action</button>
    </div>
  );
}

const tooltipFixtures: Array<[string, (node: HTMLElement) => void]> = [
  [
    'tooltip content',
    (node) => {
      node.dataset['slot'] = 'tooltip-content';
      node.dataset['state'] = 'delayed-open';
    },
  ],
  [
    'composer tag tooltip',
    (node) => {
      node.setAttribute('data-web-shell-composer-tag-tooltip', '');
      node.dataset['state'] = 'instant-open';
    },
  ],
];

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
  const closeEvent = await pressEscape(overlay!);
  expect(closeEvent.defaultPrevented).toBe(true);
  expect(document.querySelector(`[data-slot="${slot}"]`)).toBeNull();
  expect(inspectPressed()).toBe('true');
  const cancelEvent = await pressEscape(document.body);
  expect(cancelEvent.defaultPrevented).toBe(true);
  expect(inspectPressed()).toBe('false');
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
    const closeEvent = await pressEscape(popoverButton, true);
    expect(closeEvent.defaultPrevented).toBe(true);
    expect(
      portalRoot.querySelector('[data-slot="popover-content"]'),
    ).toBeNull();
    expect(inspectPressed()).toBe('true');
    const cancelEvent = await pressEscape(document.body);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');
  });

  it('defers body Escape for an open overlay only visible in the shadow portal root', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    added.push(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadow.append(portalRoot);
    await mountInspecting({ portalRoot });
    const overlay = document.createElement('div');
    overlay.dataset['slot'] = 'popover-content';
    overlay.dataset['state'] = 'open';
    portalRoot.append(overlay);
    const event = await pressEscape(document.body);
    expect(event.defaultPrevented).toBe(false);
    expect(inspectPressed()).toBe('true');
  });

  it('defers Escape targeting an open overlay inside a shadow root outside the panel portal', async () => {
    await mountInspecting();
    const host = document.createElement('div');
    document.body.append(host);
    added.push(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const overlay = document.createElement('div');
    overlay.dataset['slot'] = 'popover-content';
    overlay.dataset['state'] = 'open';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Shadow overlay action';
    overlay.append(button);
    shadow.append(overlay);
    const event = await pressEscape(button, true);
    expect(event.defaultPrevented).toBe(false);
    expect(inspectPressed()).toBe('true');
  });

  it('cancels inspection when only a closed popover content remains mounted', async () => {
    await mountInspecting();
    const closed = document.createElement('div');
    closed.dataset['slot'] = 'popover-content';
    closed.dataset['state'] = 'closed';
    document.body.append(closed);
    added.push(closed);
    const event = await pressEscape(document.body);
    expect(event.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');
  });

  it('ignores Escape while the preview panel is hidden', async () => {
    await mountInspecting();
    container!.hidden = true;
    const event = await pressEscape(document.body);
    expect(event.defaultPrevented).toBe(false);
    expect(inspectPressed()).toBe('true');
  });

  it('unregisters the panel overlay layer when the panel becomes hidden', async () => {
    await mountInspecting();
    expect(overlayStack.getSnapshot().counts.drawer).toBeGreaterThan(0);
    container!.hidden = true;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    await vi.waitFor(() => {
      expect(overlayStack.getSnapshot().counts.drawer).toBe(0);
    });
  });

  it('keeps inspection armed beneath a locked modal overlay layer', async () => {
    const onEscape = vi.fn();
    await mountInspecting({ extra: <LockedModalHost onEscape={onEscape} /> });
    const event = await pressEscape(findButton('Locked dialog action')!);
    expect(onEscape).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(inspectPressed()).toBe('true');
  });

  it('cancels inspection instead of dismissing an enclosing floating drawer', async () => {
    await mountInspecting({ insideDrawer: true });
    expect(
      container!.querySelector('[data-slot="drawer-content"]'),
    ).not.toBeNull();
    expect(overlayStack.getSnapshot().counts.drawer).toBe(2);
    const event = await pressEscape(findButton('Inspect', container!)!);
    expect(event.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');
    expect(overlayStack.getSnapshot().counts.drawer).toBe(1);
    expect(
      container!.querySelector('[data-slot="drawer-content"]'),
    ).not.toBeNull();
    expect(container!.querySelector('[data-drawer-closed]')).toBeNull();
  });

  it('cancels editable Escape inside an open drawer through the panel layer', async () => {
    await mountInspecting({ insideDrawer: true });
    const address = container!.querySelector<HTMLInputElement>(
      'input[data-web-preview-address="true"]',
    )!;
    expect(address.dataset.webPreviewDraft).toBe('false');
    const event = await pressEscape(address);
    expect(event.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');
    expect(container!.querySelector('[data-drawer-closed]')).toBeNull();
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

  it('closes an open tooltip before cancelling inspection', async () => {
    await mountInspecting({ extra: <TooltipHost /> });
    await act(async () => {
      findButton('Open tooltip')!.click();
    });
    const tooltip = document.querySelector<HTMLElement>(
      '[data-slot="tooltip-content"]',
    );
    expect(tooltip).not.toBeNull();
    const event = await pressEscape(tooltip!);
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(inspectPressed()).toBe('true');
  });

  it.each(tooltipFixtures)(
    'defers body Escape while %s is open',
    async (_label, decorate) => {
      await mountInspecting();
      const fixture = document.createElement('div');
      decorate(fixture);
      document.body.append(fixture);
      added.push(fixture);
      const event = await pressEscape(document.body);
      expect(event.defaultPrevented).toBe(false);
      expect(inspectPressed()).toBe('true');
    },
  );

  it('dispatches Escape to a registered overlay layer before cancelling inspection', async () => {
    const onEscape = vi.fn();
    await mountInspecting({ extra: <OverlayLayerHost onEscape={onEscape} /> });
    const event = await pressEscape(findButton('Fullscreen action')!);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('true');
  });

  it('lets React and native bubble closer handlers consume Escape first', async () => {
    await mountInspecting({ extra: <BubbleCloserHost /> });
    const first = await pressEscape(findButton('Bubble closer')!);
    expect(first.defaultPrevented).toBe(true);
    expect(
      container!.querySelector('[data-testid="bubble-closes"]')!.textContent,
    ).toBe('1');
    expect(inspectPressed()).toBe('true');

    const second = await pressEscape(findButton('Reject approval')!);
    expect(second.defaultPrevented).toBe(true);
    expect(
      container!.querySelector('[data-testid="bubble-closes"]')!.textContent,
    ).toBe('2');
    expect(inspectPressed()).toBe('true');
  });

  it('lets editable and keyboard-scoped closer handlers consume Escape first', async () => {
    await mountInspecting({ extra: <EditableClosers /> });
    const first = await pressEscape(
      container!.querySelector<HTMLElement>('.cm-content')!,
    );
    expect(first.defaultPrevented).toBe(true);
    expect(
      container!.querySelector('[data-testid="editable-closes"]')!.textContent,
    ).toBe('1');
    expect(inspectPressed()).toBe('true');

    const second = await pressEscape(findButton('Scoped action')!);
    expect(second.defaultPrevented).toBe(true);
    expect(
      container!.querySelector('[data-testid="editable-closes"]')!.textContent,
    ).toBe('2');
    expect(inspectPressed()).toBe('true');
  });

  it('cancels inspection when editable and keyboard-scoped targets do not consume Escape', async () => {
    await mountInspecting({
      extra: (
        <>
          <div className="cm-editor">
            <div
              className="cm-content"
              contentEditable
              suppressContentEditableWarning
              tabIndex={0}
            >
              Composer draft
            </div>
          </div>
          <div data-keyboard-scope>
            <button type="button">Scoped action</button>
          </div>
        </>
      ),
    });
    const first = await pressEscape(
      container!.querySelector<HTMLElement>('.cm-content')!,
    );
    expect(first.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');

    await act(async () => {
      findButton('Inspect', container!)!.click();
    });
    expect(inspectPressed()).toBe('true');
    const second = await pressEscape(findButton('Scoped action')!);
    expect(second.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('false');
  });

  it('keeps inspection armed when a shadow-root editable control consumes Escape', async () => {
    await mountInspecting();
    const host = document.createElement('div');
    document.body.append(host);
    added.push(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const content = document.createElement('div');
    content.className = 'cm-content';
    content.setAttribute('contenteditable', 'true');
    content.tabIndex = 0;
    let closes = 0;
    content.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closes += 1;
    });
    editor.append(content);
    shadow.append(editor);
    const event = await pressEscape(content, true);
    expect(closes).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    expect(inspectPressed()).toBe('true');
  });

  it('defers keyboard-scoped Escape to a later window listener', async () => {
    await mountInspecting({
      extra: (
        <div data-keyboard-scope>
          <button type="button">Scoped action</button>
        </div>
      ),
    });
    let closes = 0;
    const lateHandler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closes += 1;
    };
    window.addEventListener('keydown', lateHandler);
    try {
      const event = await pressEscape(findButton('Scoped action')!);
      expect(closes).toBe(1);
      expect(event.defaultPrevented).toBe(true);
      expect(inspectPressed()).toBe('true');
    } finally {
      window.removeEventListener('keydown', lateHandler);
    }
  });

  it('defers shadow-root editable Escape via composedPath to a later window listener', async () => {
    await mountInspecting();
    const host = document.createElement('div');
    document.body.append(host);
    added.push(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const content = document.createElement('div');
    content.className = 'cm-content';
    content.setAttribute('contenteditable', 'true');
    content.tabIndex = 0;
    editor.append(content);
    shadow.append(editor);
    let closes = 0;
    const lateHandler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closes += 1;
    };
    window.addEventListener('keydown', lateHandler);
    try {
      const event = await pressEscape(content, true);
      expect(closes).toBe(1);
      expect(event.defaultPrevented).toBe(true);
      expect(inspectPressed()).toBe('true');
    } finally {
      window.removeEventListener('keydown', lateHandler);
    }
  });
});
