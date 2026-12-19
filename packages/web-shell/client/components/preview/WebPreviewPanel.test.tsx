// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebPreviewPanel } from './WebPreviewPanel';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: 'http://127.0.0.1:49152' }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type TauriWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: (
        command: string,
        args?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
  };
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function renderPanel(url: string) {
  return (
    <I18nProvider language="en">
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={() => {}}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  delete (window as TauriWindow).__TAURI__;
  vi.restoreAllMocks();
});

describe('WebPreviewPanel', () => {
  it('mounts the preview iframe immediately outside the desktop shell', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('registers the preview origin with the desktop shell before mounting the iframe and clears it on unmount', async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const invoke = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    const [firstCommand, firstArgs] = invoke.mock.calls[0]!;
    expect(firstCommand).toBe('set_web_preview_origin');
    expect(firstArgs).toEqual({
      id: expect.any(String),
      url: 'http://localhost:4000/',
    });
    const panelId = (firstArgs as { id: string }).id;
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      root!.render(renderPanel('http://localhost:5173/app'));
    });

    expect(invoke).toHaveBeenNthCalledWith(2, 'set_web_preview_origin', {
      id: panelId,
      url: 'http://localhost:5173/app',
    });

    await act(async () => {
      resolveFirst();
    });
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      resolveSecond();
    });
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain(
      'http://localhost:5173/app',
    );

    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    expect(invoke).toHaveBeenLastCalledWith('set_web_preview_origin', {
      id: panelId,
      url: null,
    });
  });

  it('waits for the newest registration before remounting the preview iframe', async () => {
    const settled: Array<() => void> = [];
    const invoke = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settled.push(resolve);
        }),
    );
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });
    await act(async () => {
      settled[0]!();
    });
    expect(container.querySelector('iframe')).not.toBeNull();

    await act(async () => {
      root!.render(renderPanel('http://localhost:5173/app'));
    });
    expect(container.querySelector('iframe')).toBeNull();

    // Switching back before the replacement settles must not reuse the
    // readiness the first registration left behind.
    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      settled[2]!();
    });
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('falls back to mounting the iframe if the desktop shell rejects set_web_preview_origin', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('unknown command set_web_preview_origin'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });
});
