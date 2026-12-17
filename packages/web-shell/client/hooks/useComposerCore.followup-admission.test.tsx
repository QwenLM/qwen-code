// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function Harness({
  onSubmit,
}: {
  onSubmit: NonNullable<Parameters<typeof useComposerCore>[0]['onSubmit']>;
}) {
  latest = useComposerCore({ onSubmit, commands: [], editorTheme: {} });
  return <div ref={latest.containerRef} />;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.removeItem(getPromptHistoryStorageKey());
  latest = null;
  root = null;
  container = null;
});

describe('follow-up chip admission', () => {
  it('commits and records history when the host accepts without invoking the callback', async () => {
    const onSubmit = vi.fn(() => true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={null}>
            <Harness onSubmit={onSubmit} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const commitAccepted = vi.fn();
    let accepted = false;
    act(() => {
      accepted = latest!.selectFollowupChip(
        'accepted without callback',
        commitAccepted,
      );
    });
    expect(accepted).toBe(true);
    expect(commitAccepted).toHaveBeenCalledOnce();
    expect(localStorage.getItem(getPromptHistoryStorageKey()) ?? '').toContain(
      'accepted without callback',
    );
  });

  it('commits an asynchronous admission after the host settles', async () => {
    let admit: (() => void) | undefined;
    const onSubmit = vi.fn(
      (
        _text: string,
        _images?: unknown,
        _files?: unknown,
        commitAccepted?: () => void,
      ) => {
        admit = commitAccepted;
        return undefined;
      },
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={null}>
            <Harness onSubmit={onSubmit} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const commitAccepted = vi.fn();
    act(() => {
      latest!.selectFollowupChip('async admission', commitAccepted);
    });
    expect(commitAccepted).not.toHaveBeenCalled();
    await act(async () => {
      admit?.();
    });
    expect(commitAccepted).toHaveBeenCalledOnce();
  });

  it('reports acceptance and commits when a false-returning host admits later', async () => {
    const onSubmit = vi.fn(
      (
        _text: string,
        _images?: unknown,
        _files?: unknown,
        commit?: () => void,
      ) => {
        queueMicrotask(() => commit?.());
        return false;
      },
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={null}>
            <Harness onSubmit={onSubmit} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const commitAccepted = vi.fn();
    let accepted = false;
    act(() => {
      accepted = latest!.selectFollowupChip('deferred false', commitAccepted);
    });
    expect(accepted).toBe(true);
    expect(commitAccepted).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(commitAccepted).toHaveBeenCalledOnce();
    expect(localStorage.getItem(getPromptHistoryStorageKey()) ?? '').toContain(
      'deferred false',
    );
  });

  it('commits and reports acceptance when the host calls back synchronously and returns false', async () => {
    const onSubmit = vi.fn((...args: unknown[]) => {
      (args[3] as (() => void) | undefined)?.();
      return false;
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={null}>
            <Harness onSubmit={onSubmit} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const commitAccepted = vi.fn();
    let accepted = false;
    act(() => {
      accepted = latest!.selectFollowupChip('sync false', commitAccepted);
    });
    expect(accepted).toBe(true);
    expect(commitAccepted).toHaveBeenCalledOnce();
    expect(localStorage.getItem(getPromptHistoryStorageKey()) ?? '').toContain(
      'sync false',
    );
  });

  it('commits once when the host calls back synchronously and again after settlement', async () => {
    let repeat: (() => void) | undefined;
    const onSubmit = vi.fn((...args: unknown[]) => {
      const commit = args[3] as (() => void) | undefined;
      commit?.();
      repeat = commit;
      return false;
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={null}>
            <Harness onSubmit={onSubmit} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const commitAccepted = vi.fn();
    act(() => {
      expect(
        latest!.selectFollowupChip('sync and repeat', commitAccepted),
      ).toBe(true);
    });
    expect(commitAccepted).toHaveBeenCalledOnce();
    await act(async () => {
      repeat?.();
      await Promise.resolve();
    });
    expect(commitAccepted).toHaveBeenCalledOnce();
    expect(
      JSON.parse(localStorage.getItem(getPromptHistoryStorageKey()) ?? '[]'),
    ).toEqual(['sync and repeat']);
  });
});
