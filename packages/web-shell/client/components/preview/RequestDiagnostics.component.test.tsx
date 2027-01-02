// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { act, useState, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import { RequestDiagnostics } from './RequestDiagnostics';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const session = {
  bridgeId: 'bridge-1',
  proxyUrl: 'http://localhost:55101/',
  proxyOrigin: 'http://localhost:55101',
  nonce: 'nonce-1',
};

function makePort() {
  return {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((event: { data: unknown }) => void),
  };
}

function installChannel(port: ReturnType<typeof makePort>) {
  const remote = {};
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = port;
      port2 = remote;
    },
  );
  return remote;
}

function makeFrame() {
  return {
    current: {
      contentWindow: { postMessage: vi.fn() },
    },
  } as unknown as RefObject<HTMLIFrameElement | null>;
}

function mount(element: React.ReactNode) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(element));
}

function failure(ms: number) {
  return { data: { status: 503, method: 'GET', path: '/*', ms } };
}

it('stays ready after the bridge acknowledges before the timeout', () => {
  vi.useFakeTimers();
  const port = makePort();
  installChannel(port);
  const frame = makeFrame();
  mount(
    <I18nProvider language="en">
      <RequestDiagnostics
        frame={frame}
        session={session}
        enabled
        onChange={() => {}}
      />
    </I18nProvider>,
  );
  expect(frame.current?.contentWindow?.postMessage).toHaveBeenCalledWith(
    {
      channel: PREVIEW_BRIDGE_CHANNEL,
      nonce: session.nonce,
      type: 'observe-requests',
    },
    session.proxyOrigin,
    [expect.any(Object)],
  );
  act(() => port.onmessage!({ data: 'ready' }));
  expect(container!.textContent).toContain(
    'Waiting for same-origin fetch errors',
  );
  act(() => {
    vi.advanceTimersByTime(2500);
  });
  expect(container!.textContent).toContain(
    'Waiting for same-origin fetch errors',
  );
  expect(container!.textContent).not.toContain(
    'Request diagnostics unavailable.',
  );
  expect(port.postMessage).not.toHaveBeenCalledWith('stop');
  expect(port.close).not.toHaveBeenCalled();
});

it('stops at 50 failure lines and retires the port once', () => {
  const port = makePort();
  installChannel(port);
  mount(
    <I18nProvider language="en">
      <RequestDiagnostics
        frame={makeFrame()}
        session={session}
        enabled
        onChange={() => {}}
      />
    </I18nProvider>,
  );
  act(() => port.onmessage!({ data: 'ready' }));
  act(() => {
    for (let index = 0; index < 51; index += 1) {
      port.onmessage?.(failure(index));
    }
  });
  expect(container!.textContent).toContain('(50/50)');
  expect(container!.textContent).not.toContain('(51/50)');
  expect(port.postMessage).toHaveBeenCalledTimes(1);
  expect(port.postMessage).toHaveBeenCalledWith('stop');
  expect(port.close).toHaveBeenCalledTimes(1);
  expect(port.onmessage).toBeNull();
});

it('clears lines and resets to pending when request capture is disabled', () => {
  const port = makePort();
  installChannel(port);
  function Harness() {
    const [enabled, setEnabled] = useState(true);
    return (
      <I18nProvider language="en">
        <RequestDiagnostics
          frame={makeFrame()}
          session={session}
          enabled={enabled}
          onChange={setEnabled}
        />
      </I18nProvider>
    );
  }
  mount(<Harness />);
  act(() => {
    port.onmessage!({ data: 'ready' });
    port.onmessage!(failure(12));
  });
  expect(container!.textContent).toContain('503 GET /* · 12 ms');
  const toggle = () => container!.querySelector<HTMLInputElement>('input')!;
  act(() => toggle().click());
  expect(port.postMessage).toHaveBeenCalledWith('stop');
  expect(port.close).toHaveBeenCalled();
  act(() => toggle().click());
  expect(container!.textContent).not.toContain('503 GET');
  expect(container!.textContent).toContain('…');
  expect(container!.textContent).not.toContain(
    'Waiting for same-origin fetch errors',
  );
});
