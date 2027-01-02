// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PreviewDiagnosticsDrawer } from './PreviewDiagnosticsDrawer';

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('localizes severity chips without changing stored kinds', async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="zh-CN">
        <PreviewDiagnosticsDrawer
          frame={createRef<HTMLIFrameElement>()}
          session={{
            bridgeId: 'bridge-1',
            proxyUrl: 'http://localhost:55101/',
            proxyOrigin: 'http://localhost:55101',
            nonce: 'nonce-1',
          }}
          rounds={{
            current: [
              {
                key: 'console-error:boom',
                kind: 'console-error',
                message: 'boom',
                count: 2,
              },
            ],
          }}
          round="current"
          filter="all"
          onRoundChange={() => {}}
          onFilterChange={() => {}}
          onClear={() => {}}
        />
      </I18nProvider>,
    );
  });
  expect(container.textContent).toContain('控制台错误');
  expect(container.textContent).toContain('×2');
  expect(container.textContent).not.toContain('console-error');
});

it('resets request capture when Clear is clicked', async () => {
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((event: { data: unknown }) => void),
  };
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = port;
      port2 = {};
    },
  );
  const frame = createRef<HTMLIFrameElement>();
  frame.current = {
    contentWindow: { postMessage: vi.fn() },
  } as unknown as HTMLIFrameElement;
  const onClear = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <PreviewDiagnosticsDrawer
          frame={frame}
          session={{
            bridgeId: 'bridge-1',
            proxyUrl: 'http://localhost:55101/',
            proxyOrigin: 'http://localhost:55101',
            nonce: 'nonce-1',
          }}
          rounds={{
            current: [
              {
                key: 'console-error:boom',
                kind: 'console-error',
                message: 'boom',
                count: 1,
              },
            ],
          }}
          round="current"
          filter="all"
          onRoundChange={() => {}}
          onFilterChange={() => {}}
          onClear={onClear}
        />
      </I18nProvider>,
    );
  });
  const toggle = () => container!.querySelector<HTMLInputElement>('input')!;
  act(() => toggle().click());
  expect(toggle().checked).toBe(true);
  act(() => {
    container!
      .querySelector<HTMLButtonElement>(
        '[aria-label="Clear captured diagnostics"]',
      )!
      .click();
  });
  expect(toggle().checked).toBe(false);
  expect(port.postMessage).toHaveBeenCalledWith('stop');
  expect(port.close).toHaveBeenCalled();
  expect(onClear).toHaveBeenCalledTimes(1);
});
