// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import type { UseComposerCoreReturn } from './useComposerCore';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types';
import { ComposerWorkspaceProvider } from './useComposerWorkspace';

function wrapWorkspace(shell?: 'bash' | 'powershell' | 'cmd') {
  const value = {
    baseUrl: 'http://127.0.0.1',
    workspaceCwd: '/repo/a',
    status: 'ready',
    capabilities: {
      features: [],
      workspaces: [],
      ...(shell ? { shell } : {}),
    },
    client: { workspaceByCwd: vi.fn() },
  } as unknown as DaemonWorkspaceContextValue;
  return (children: React.ReactNode) => (
    <ComposerWorkspaceProvider value={value}>
      {children}
    </ComposerWorkspaceProvider>
  );
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  localStorage.clear();
  vi.restoreAllMocks();
  latest = null;
});

function typeText(textarea: HTMLTextAreaElement, text: string) {
  act(() => {
    latest!.mobileComposer!.onChange({
      target: Object.assign(textarea, {
        value: text,
        selectionStart: text.length,
        selectionEnd: text.length,
      }),
    } as React.ChangeEvent<HTMLTextAreaElement>);
  });
}

async function waitForDebounce() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 180));
  });
}

describe('useComposerCore shell history quick strip data', () => {
  it('exposes recent unique shell history and fills a clicked command', async () => {
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['ls -la', 'git status', 'ls -la']),
    );
    await mountComposerHarness({
      coarse: true,
      onSubmit: vi.fn(),
      commands: [],
      shellModeEnabled: true,
      onComposer: (composer) => {
        latest = composer;
      },
    });
    expect(latest!.shellHistoryQuickItems).toEqual([]);

    act(() => latest!.setShellMode(true));
    expect(latest!.shellHistoryQuickItems).toEqual(['ls -la', 'git status']);

    act(() => latest!.fillShellHistoryCommand('git status'));
    expect(latest!.getText()).toBe('git status');
    expect(document.activeElement).toBe(
      document.querySelector('textarea[data-web-shell-composer-editor]'),
    );
    expect(latest!.shellHistoryQuickItems).toEqual([]);
  });

  it('reloads quick items when the composer history scope switches', async () => {
    localStorage.setItem(
      `qwen-web-shell-command-history:${encodeURIComponent('/repo/a')}`,
      JSON.stringify(['echo A']),
    );
    localStorage.setItem(
      `qwen-web-shell-command-history:${encodeURIComponent('/repo/b')}`,
      JSON.stringify(['echo B']),
    );
    const mount = await mountComposerHarness({
      coarse: true,
      onSubmit: vi.fn(),
      commands: [],
      shellModeEnabled: true,
      atWorkspaceCwd: '/repo/a',
      onComposer: (composer) => {
        latest = composer;
      },
    });
    act(() => latest!.setShellMode(true));
    expect(latest!.shellHistoryQuickItems).toEqual(['echo A']);

    await mount.rerender({ atWorkspaceCwd: '/repo/b' });
    expect(latest!.shellMode).toBe(false);
    act(() => latest!.setShellMode(true));
    expect(latest!.shellHistoryQuickItems).toEqual(['echo B']);
  });
});

describe('useComposerCore mobile shell mode @ completion', () => {
  it('inserts a plain workspace path into the touch textarea without a tag', async () => {
    const searchWorkspaceFiles = vi
      .fn()
      .mockResolvedValue(['packages/web-shell/client/App.tsx']);
    await mountComposerHarness({
      coarse: true,
      onSubmit: vi.fn(),
      commands: [],
      shellModeEnabled: true,
      fileReferenceActions: { searchWorkspaceFiles },
      wrap: wrapWorkspace('bash'),
      onComposer: (composer) => {
        latest = composer;
      },
    });
    act(() => latest!.setShellMode(true));
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;

    act(() => latest!.pressEditingKey('at'));
    expect(latest!.atMenu?.providers.map((provider) => provider.id)).toEqual([
      'files',
    ]);

    typeText(textarea, '@App');
    await waitForDebounce();
    expect(latest!.atMenu?.items.map((item) => item.label)).toEqual([
      'packages/web-shell/client/App.tsx',
    ]);

    act(() => expect(latest!.acceptAtCompletion(0)).toBe(true));

    expect(latest!.getText()).toBe('packages/web-shell/client/App.tsx ');
    expect(latest!.composerTags).toEqual([]);
    expect(latest!.atMenu).toBeNull();
    expect(textarea.value).toBe('packages/web-shell/client/App.tsx ');
  });

  it('keeps @ completion closed when the daemon does not advertise a shell', async () => {
    const searchWorkspaceFiles = vi.fn().mockResolvedValue(['x&calc&y.txt']);
    await mountComposerHarness({
      coarse: true,
      onSubmit: vi.fn(),
      commands: [],
      shellModeEnabled: true,
      fileReferenceActions: { searchWorkspaceFiles },
      wrap: wrapWorkspace(),
      onComposer: (composer) => {
        latest = composer;
      },
    });
    act(() => latest!.setShellMode(true));
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;

    act(() => latest!.pressEditingKey('at'));
    expect(latest!.atMenu).toBeNull();
    typeText(textarea, '@x');
    await waitForDebounce();
    expect(latest!.atMenu).toBeNull();
    expect(latest!.getText()).toBe('@x');
    expect(searchWorkspaceFiles).not.toHaveBeenCalled();
  });
});
