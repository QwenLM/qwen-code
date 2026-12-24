// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import type { UseComposerCoreReturn } from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  latest = null;
});

async function mount(options: { onSubmit?: ReturnType<typeof vi.fn> } = {}) {
  const onSubmit =
    options.onSubmit ??
    vi.fn((_text, _images, _files, commitAccepted) => {
      commitAccepted?.();
      return true;
    });
  await mountComposerHarness({
    onSubmit,
    shellModeEnabled: true,
    onComposer: (composer) => {
      latest = composer;
    },
  });
  return { onSubmit, core: () => latest! };
}

async function ingestDraftFile(core: () => UseComposerCoreReturn) {
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await act(async () => {
    expect(core().ingestFiles([file])).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(core().pastedFiles).toHaveLength(1);
}

describe('composer palette slash-command entry points', () => {
  it('submits a palette slash command as a slash command without consuming draft text, inline tags, or attachments', async () => {
    const { onSubmit, core } = await mount();
    act(() => core().setText('unsent draft'));
    act(() => {
      core().addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        {
          placement: 'inline',
        },
      );
    });
    await ingestDraftFile(core);
    expect(core().getText()).toContain('@orders');
    const draftBefore = core().getText();

    act(() => {
      core().submit({
        text: '/help',
        forceSlash: true,
        preserveDraft: true,
      });
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [text, images, files, , metadata] = onSubmit.mock.calls[0];
    expect(text).toBe('/help');
    expect(images).toBeUndefined();
    expect(files).toBeUndefined();
    expect(metadata?.shellMode).not.toBe(true);
    expect(core().getText()).toBe(draftBefore);
    expect(core().getText()).toContain('unsent draft');
    expect(core().pastedFiles).toHaveLength(1);
  });

  it('runs a palette slash command explicitly in shell mode without sending a shell prompt or clearing the shell draft', async () => {
    const { onSubmit, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));

    act(() => {
      core().submit({
        text: '/theme-sync',
        forceSlash: true,
        preserveDraft: true,
      });
    });

    const [text, , , , metadata] = onSubmit.mock.calls[0];
    expect(text).toBe('/theme-sync');
    expect(metadata?.shellMode).not.toBe(true);
    expect(core().shellMode).toBe(true);
    expect(core().getText()).toBe('git status');
  });

  it('prepends an insert-mode slash command to existing draft content, keeps attachments, and exits shell mode', async () => {
    const { core } = await mount();
    act(() => core().setText('keep this prompt'));
    await ingestDraftFile(core);

    act(() => {
      core().setText('/theme-sync ', {
        prepend: true,
        exitShellMode: true,
      });
    });
    expect(core().getText()).toBe('/theme-sync keep this prompt');
    expect(core().pastedFiles).toHaveLength(1);

    act(() => core().clear());
    act(() => core().setShellMode(true));
    act(() => core().setText('git status'));
    act(() => {
      core().setText('/theme-sync ', {
        prepend: true,
        exitShellMode: true,
      });
    });
    expect(core().shellMode).toBe(false);
    expect(core().getText()).toBe('/theme-sync git status');

    act(() => core().clear());
    act(() => {
      core().setText('/theme-sync ', {
        prepend: true,
        exitShellMode: true,
      });
    });
    expect(core().getText()).toBe('/theme-sync ');
  });
});
