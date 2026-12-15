/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { Config, OutputStyleDefinition } from '@qwen-code/qwen-code-core';
import {
  BUILT_IN_OUTPUT_STYLES,
  loadOutputStyleCatalog,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { useOutputStyleCommand } from './use-output-style-command.js';

vi.mock('@qwen-code/qwen-code-core', async () => {
  const { isSystemMdActive, resolveMainSessionOutputStyle } = await import(
    '@qwen-code/qwen-code-core/core/prompts.js'
  );
  return {
    ...(await import('@qwen-code/qwen-code-core/core/output-styles.js')),
    ...(await import('@qwen-code/qwen-code-core/utils/debugLogger.js')),
    ...(await import('@qwen-code/qwen-code-core/core/output-style-files.js')),
    isSystemMdActive,
    resolveMainSessionOutputStyle,
    loadOutputStyleCatalog: vi.fn(),
  };
});
const mockedLoadCatalog = vi.mocked(loadOutputStyleCatalog);

const CUSTOM_STYLE: OutputStyleDefinition = {
  name: 'Reviewer',
  source: 'project',
  description: 'Reviews without editing',
  keepCodingInstructions: false,
  prompt: 'Review only.',
};

describe('useOutputStyleCommand', () => {
  let setOutputStyle: ReturnType<typeof vi.fn>;
  let refreshSystemInstruction: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let addItem: ReturnType<typeof vi.fn>;
  let recordSlashCommand: ReturnType<typeof vi.fn>;
  let config: Config;
  let settings: LoadedSettings;

  beforeEach(() => {
    mockedLoadCatalog.mockReset();
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      CUSTOM_STYLE,
    ]);
    setOutputStyle = vi.fn();
    refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
    setValue = vi.fn();
    addItem = vi.fn();
    recordSlashCommand = vi.fn();
    config = {
      setOutputStyle,
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getLlmClient: () => ({ refreshSystemInstruction }),
      getSystemPrompt: vi.fn().mockReturnValue(undefined),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      getInputFormat: vi.fn().mockReturnValue('text'),
      isInteractive: vi.fn().mockReturnValue(true),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/repo'),
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Config;
    settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
    } as unknown as LoadedSettings;
  });

  it('loads the catalog, then opens the dialog with it', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );
    expect(result.current.isOutputStyleDialogOpen).toBe(false);
    expect(result.current.outputStyleChoices).toEqual(BUILT_IN_OUTPUT_STYLES);

    act(() => result.current.openOutputStyleDialog());
    expect(result.current.isOutputStyleDialogOpen).toBe(true);
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );
    expect(mockedLoadCatalog).toHaveBeenCalledWith({ projectRoot: '/repo' });
    expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE);
  });

  it('re-reads the catalog on every open', async () => {
    // A style file added, edited or removed mid-session must show up on the
    // next open, so the read cannot be memoised across opens.
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );

    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );
    await act(async () => result.current.handleOutputStyleSelect(undefined));
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    expect(mockedLoadCatalog).toHaveBeenCalledTimes(2);
  });

  it('offers an active style the catalog no longer carries', async () => {
    // The catalog skips a file it cannot read or parse, so the running style
    // can be missing from it. Dropping the row would pre-select `default` and
    // let one Enter persist that over the user's setting.
    mockedLoadCatalog.mockResolvedValue([...BUILT_IN_OUTPUT_STYLES]);
    config.getOutputStyle = vi.fn().mockReturnValue(CUSTOM_STYLE);
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );

    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    // The row the dialog shows must also resolve when it is selected.
    await act(async () => result.current.handleOutputStyleSelect('Reviewer'));
    expect(setOutputStyle).toHaveBeenCalledWith(CUSTOM_STYLE);
  });

  it('does not duplicate an active style the catalog spells differently', async () => {
    config.getOutputStyle = vi
      .fn()
      .mockReturnValue({ ...CUSTOM_STYLE, name: 'reviewer' });
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );

    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    expect(result.current.outputStyleChoices).toEqual([
      ...BUILT_IN_OUTPUT_STYLES,
      CUSTOM_STYLE,
    ]);
  });

  it('reports a catalog read failure and closes without a selection', async () => {
    mockedLoadCatalog.mockRejectedValue(new Error('EACCES'));
    config.getOutputStyle = vi.fn().mockReturnValue(CUSTOM_STYLE);
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );

    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.isOutputStyleDialogOpen).toBe(false),
    );
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('EACCES'),
      }),
      expect.any(Number),
    );
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('applies and persists the selected style, then reports it', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    await act(async () => result.current.handleOutputStyleSelect('Concise'));

    expect(setOutputStyle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Concise' }),
    );
    expect(refreshSystemInstruction).toHaveBeenCalled();
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'general.outputStyle',
      'Concise',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'info' }),
      expect.any(Number),
    );
    expect(result.current.isOutputStyleDialogOpen).toBe(false);
  });

  it('applies a custom style offered by the dialog', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    await act(async () => result.current.handleOutputStyleSelect('Reviewer'));

    expect(setOutputStyle).toHaveBeenCalledWith(CUSTOM_STYLE);
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  it('reports a name the dialog did not offer instead of applying it', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );

    await act(async () => result.current.handleOutputStyleSelect('Nope'));

    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
      expect.any(Number),
    );
  });

  it('clears the style when "default" is chosen', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    await act(async () => result.current.handleOutputStyleSelect('default'));

    expect(setOutputStyle).toHaveBeenCalledWith(undefined);
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'general.outputStyle',
      'default',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(result.current.isOutputStyleDialogOpen).toBe(false);
  });

  it('stays closed when a dismissed open resolves its load afterwards', async () => {
    // The open suspends on the disk read, so a dismissal can land while it is
    // in flight. Without a generation guard the stale continuation re-opens
    // the dialog the user just closed, and the next Enter is captured by it.
    let releaseLoad: (() => void) | undefined;
    mockedLoadCatalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLoad = () =>
            resolve([...BUILT_IN_OUTPUT_STYLES, CUSTOM_STYLE]);
        }),
    );

    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );
    act(() => result.current.openOutputStyleDialog());
    expect(result.current.isOutputStyleDialogOpen).toBe(true);
    expect(result.current.outputStyleChoices).toEqual([]);
    await act(async () => result.current.handleOutputStyleSelect(undefined));
    expect(result.current.isOutputStyleDialogOpen).toBe(false);

    await act(async () => {
      releaseLoad?.();
      await Promise.resolve();
    });

    expect(result.current.isOutputStyleDialogOpen).toBe(false);
    expect(result.current.outputStyleChoices).toEqual([]);
  });

  it('stays closed and silent when a dismissed open fails its load afterwards', async () => {
    let failLoad: (() => void) | undefined;
    mockedLoadCatalog.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failLoad = () => reject(new Error('EACCES'));
        }),
    );

    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );
    act(() => result.current.openOutputStyleDialog());
    await act(async () => result.current.handleOutputStyleSelect(undefined));
    expect(result.current.isOutputStyleDialogOpen).toBe(false);

    await act(async () => {
      failLoad?.();
      await Promise.resolve();
    });

    // The read the user walked away from must not report into the chat.
    expect(addItem).not.toHaveBeenCalled();
    expect(result.current.isOutputStyleDialogOpen).toBe(false);
  });

  it('ignores the first catalog when a second open resolves sooner', async () => {
    const staleStyle: OutputStyleDefinition = {
      ...CUSTOM_STYLE,
      name: 'Stale',
    };
    let releaseFirstLoad: (() => void) | undefined;
    mockedLoadCatalog
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstLoad = () =>
              resolve([...BUILT_IN_OUTPUT_STYLES, staleStyle]);
          }),
      )
      .mockResolvedValueOnce([...BUILT_IN_OUTPUT_STYLES, CUSTOM_STYLE]);

    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );
    act(() => result.current.openOutputStyleDialog());
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    await act(async () => {
      releaseFirstLoad?.();
      await Promise.resolve();
    });

    expect(result.current.isOutputStyleDialogOpen).toBe(true);
    expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE);
    expect(result.current.outputStyleChoices).not.toContainEqual(staleStyle);
    // Both opens issued their own read: the winner is the last invoked, not
    // whichever read happened to come back first.
    expect(mockedLoadCatalog).toHaveBeenCalledTimes(2);
  });

  it('cancels without mutating config or settings on undefined', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config),
    );
    act(() => result.current.openOutputStyleDialog());
    await waitFor(() =>
      expect(result.current.outputStyleChoices).toContainEqual(CUSTOM_STYLE),
    );

    await act(async () => result.current.handleOutputStyleSelect(undefined));

    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result.current.isOutputStyleDialogOpen).toBe(false);
  });

  it('records the feedback row for session replay', async () => {
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );

    await act(async () => result.current.handleOutputStyleSelect('Concise'));

    const [item] = addItem.mock.calls[0];
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/output-style',
      outputHistoryItems: [item],
    });
  });

  it('reports persistence failures in chat without applying the style', async () => {
    setValue.mockImplementation(() => {
      throw new Error('read-only settings');
    });
    const { result } = renderHook(() =>
      useOutputStyleCommand(settings, config, addItem),
    );

    await act(async () => result.current.handleOutputStyleSelect('Concise'));

    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('read-only settings'),
      }),
      expect.any(Number),
    );
    const [item] = addItem.mock.calls[0];
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/output-style',
      outputHistoryItems: [item],
    });
  });
});
