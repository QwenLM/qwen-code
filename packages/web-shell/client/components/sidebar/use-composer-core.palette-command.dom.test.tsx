// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  mockComposerPointerDevice,
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';
import type { UseComposerCoreReturn } from '../../hooks/useComposerCore';
import { createReplyQuote } from '../../utils/reply-quote';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  latest = null;
});

async function mount(
  options: { onSubmit?: ReturnType<typeof vi.fn>; coarse?: boolean } = {},
) {
  const onSubmit =
    options.onSubmit ??
    vi.fn((_text, _images, _files, commitAccepted) => {
      commitAccepted?.();
      return true;
    });
  if (options.coarse !== undefined) {
    mockComposerPointerDevice(options.coarse);
  }
  const harness = await mountComposerHarness({
    onSubmit,
    shellModeEnabled: true,
    onComposer: (composer) => {
      latest = composer;
    },
  });
  return {
    onSubmit,
    core: () => latest!,
    textarea: () => harness.getTextarea(),
  };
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

  it('prepends an insert-mode slash command on touch and keeps the caret after the prefix', async () => {
    const { core, textarea } = await mount({ coarse: true });
    act(() => core().setShellMode(true));
    act(() => core().setText('keep draft'));

    act(() => {
      core().setText('/theme ', { prepend: true, exitShellMode: true });
    });

    expect(core().shellMode).toBe(false);
    expect(core().getText()).toBe('/theme keep draft');
    expect(textarea().value).toBe('/theme keep draft');
    expect([textarea().selectionStart, textarea().selectionEnd]).toEqual([
      7, 7,
    ]);

    act(() => core().insertText('dark '));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(core().getText()).toBe('/theme dark keep draft');
  });

  it('excludes restored draft annotations when force-executing a palette slash command', async () => {
    const { onSubmit, core } = await mount();
    act(() => {
      core().setText('/help keep this');
      core().handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 5,
          text: '/help',
          reference: { id: 'file:help.ts', kind: 'file', value: 'help.ts' },
        },
      ]);
    });

    act(() => {
      core().submit({
        text: '/help',
        forceSlash: true,
        preserveDraft: true,
      });
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const metadata = onSubmit.mock.calls[0][4];
    expect(metadata).not.toHaveProperty('inputAnnotations');
  });

  it('honors shell mode and draft preservation for an explicit inline-tag submit', async () => {
    const { onSubmit, core } = await mount();
    act(() => core().setShellMode(true));
    act(() => core().setText('my draft'));
    await ingestDraftFile(core);

    act(() => {
      core().submit({
        text: '/help',
        tagPlacement: 'inline',
        tags: [],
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
    expect(core().getText()).toBe('my draft');
    expect(core().pastedFiles).toHaveLength(1);
  });

  it('ignores an empty forceSlash submit when the draft only holds reply quotes', async () => {
    const { onSubmit, core } = await mount();
    const quote = createReplyQuote({
      messageId: 'assistant-palette-empty',
      text: 'Quote without body',
    })!;
    act(() => {
      core().handle.addReplyQuote?.(quote);
    });
    act(() => {
      core().submit({ forceSlash: true, preserveDraft: true });
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(core().handle.getReplyQuotes?.()).toEqual([quote]);
  });

  it('skips draft quotes when force-executing a palette slash command', async () => {
    const { onSubmit, core } = await mount();
    const quote = createReplyQuote({
      messageId: 'assistant-palette-quote',
      text: 'Unsent palette quote',
    })!;
    act(() => {
      core().handle.addReplyQuote?.(quote);
      core().setText('unsent body');
    });
    act(() => {
      core().submit({
        text: '/help',
        forceSlash: true,
        preserveDraft: true,
      });
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toBe('/help');
    expect(onSubmit.mock.calls[0]![0]).not.toContain('qwen-quote://');
    expect(core().handle.getReplyQuotes?.()).toEqual([quote]);
    expect(core().getText()).toBe('unsent body');
  });
});
