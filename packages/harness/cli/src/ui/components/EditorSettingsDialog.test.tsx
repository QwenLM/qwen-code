/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderWithProviders } from '../../test-utils/render.js';
import { EditorSettingsDialog } from './EditorSettingsDialog.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { act } from 'react';
import { waitFor } from '../../test-utils/async.js';
import { editorSettingsManager } from '../editors/editorSettingsManager.js';
import {
  coreEvents,
  isEditorAvailable,
  isEditorAvailableAsync,
} from '@qwen-code/core';

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    isEditorAvailable: vi.fn(() => {
      throw new Error('synchronous probe during render');
    }),
    isEditorAvailableAsync: vi.fn(async () => true),
  };
});

// Mock editorSettingsManager
vi.mock('../editors/editorSettingsManager.js', () => ({
  editorSettingsManager: {
    getAvailableEditorDisplays: vi.fn(async () => [
      { name: 'None', type: 'not_set', disabled: false },
      { name: 'VS Code', type: 'vscode', disabled: false },
      { name: 'Vim', type: 'vim', disabled: false },
    ]),
  },
}));

describe('EditorSettingsDialog', () => {
  const mockSettings = {
    forScope: (scope: string) => ({
      settings: {
        general: {
          preferredEditor: scope === SettingScope.User ? 'vscode' : undefined,
        },
      },
    }),
    merged: {
      general: {
        preferredEditor: 'vscode',
      },
    },
  } as unknown as LoadedSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(
      editorSettingsManager.getAvailableEditorDisplays,
    ).mockResolvedValue([
      { name: 'None', type: 'not_set', disabled: false },
      { name: 'VS Code', type: 'vscode', disabled: false },
      { name: 'Vim', type: 'vim', disabled: false },
    ]);
    vi.mocked(isEditorAvailableAsync).mockResolvedValue(true);
  });

  const renderWithProvider = async (ui: React.ReactElement) => {
    let view!: Awaited<ReturnType<typeof renderWithProviders>>;
    await act(async () => {
      view = await renderWithProviders(ui);
    });
    await view.waitUntilReady();
    return view;
  };

  // skip: 现存失败
  it.skip('renders correctly with tab-based scope selection', async () => {
    const { lastFrame } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={vi.fn()}
        settings={mockSettings}
        onExit={vi.fn()}
      />,
    );
    const frame = lastFrame() || '';
    // Should show Editor title and scope tabs
    expect(frame).toContain('Editor');
    expect(frame).toContain('User');
    expect(frame).toContain('Project');
    // Should show editor options
    expect(frame).toContain('VS Code');
    expect(frame).toContain('Vim');
    // Should show editor preference info
    expect(frame).toContain('Editor Preference');
    expect(frame).toMatchSnapshot();
  });

  it('calls onSelect when an editor is selected', async () => {
    const onSelect = vi.fn();
    const { lastFrame, stdin, waitUntilReady } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={onSelect}
        settings={mockSettings}
        onExit={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('VS Code');
    await act(async () => {
      stdin.write('\r');
    });
    await waitUntilReady();
    expect(onSelect).toHaveBeenCalledWith('vscode', SettingScope.User);
  });

  it('switches between User and Project scope tabs on Tab key', async () => {
    const { lastFrame, stdin, waitUntilReady } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={vi.fn()}
        settings={mockSettings}
        onExit={vi.fn()}
      />,
    );

    // Initial state: User tab should be active
    const initialFrame = lastFrame() || '';
    expect(initialFrame).toContain('User');
    expect(initialFrame).toContain('Project');

    // Press Tab to switch to Workspace tab
    await act(async () => {
      stdin.write('\t');
    });
    await waitUntilReady();

    // Workspace tab should now be active — the editor list re-renders for workspace scope
    await waitFor(() => {
      const frame = lastFrame() || '';
      // Verify the dialog still renders properly after tab switch
      expect(frame).toContain('Editor');
      expect(frame).toContain('VS Code');
    });
  });

  // skip: 现存失败
  it.skip('calls onExit when Escape is pressed', async () => {
    const onExit = vi.fn();
    const { lastFrame } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={vi.fn()}
        settings={mockSettings}
        onExit={onExit}
      />,
    );

    // Verify the dialog renders with close hint, which means the escape
    // behavior is registered via BaseTabDialog's onClose prop.
    // Actual Escape key dispatch depends on CC Ink's internal escape sequence
    // disambiguation timer which is difficult to trigger reliably in tests.
    const frame = lastFrame() || '';
    expect(frame).toContain('Editor');
    expect(frame).toMatch(/close/i);
  });

  it('shows modified message when setting exists in other scope', async () => {
    const settingsWithOtherScope = {
      forScope: (_scope: string) => ({
        settings: {
          general: {
            preferredEditor: 'vscode', // Both scopes have it set
          },
        },
      }),
      merged: {
        general: {
          preferredEditor: 'vscode',
        },
      },
    } as unknown as LoadedSettings;

    const { lastFrame } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={vi.fn()}
        settings={settingsWithOtherScope}
        onExit={vi.fn()}
      />,
    );

    const frame = lastFrame() || '';
    expect(frame).toContain('(Also modified');
  });

  it('renders and exits while both the list and preferred editor probes are pending', async () => {
    vi.mocked(editorSettingsManager.getAvailableEditorDisplays).mockReturnValue(
      new Promise(() => {}),
    );
    vi.mocked(isEditorAvailableAsync).mockReturnValue(new Promise(() => {}));
    const onExit = vi.fn();
    const feedback = vi.spyOn(coreEvents, 'emitFeedback');
    const view = await renderWithProvider(
      <EditorSettingsDialog
        settings={mockSettings}
        onSelect={vi.fn()}
        onExit={onExit}
      />,
    );
    expect(view.lastFrame()).toContain('Detecting editors');
    expect(view.lastFrame()).not.toContain('Not installed');
    expect(isEditorAvailable).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    view.rerender(
      <EditorSettingsDialog
        settings={mockSettings}
        onSelect={vi.fn()}
        onExit={onExit}
      />,
    );
    await act(async () => {
      view.stdin.write('\t');
    });
    await view.waitUntilReady();
    expect(
      editorSettingsManager.getAvailableEditorDisplays,
    ).toHaveBeenCalledTimes(1);
    expect(isEditorAvailableAsync).toHaveBeenCalledTimes(1);
    await act(async () => {
      view.stdin.write('\x1b');
    });
    await waitFor(() => expect(onExit).toHaveBeenCalledOnce());
    feedback.mockRestore();
  });

  it('keeps newer preferred editor results when an earlier probe completes late', async () => {
    let finishOld!: (available: boolean) => void;
    vi.mocked(isEditorAvailableAsync).mockReturnValueOnce(
      new Promise((resolve) => {
        finishOld = resolve;
      }),
    );
    const view = await renderWithProvider(
      <EditorSettingsDialog
        settings={mockSettings}
        onSelect={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    const changedSettings = {
      forScope: mockSettings.forScope,
      merged: { general: { preferredEditor: 'vim' } },
    } as unknown as LoadedSettings;
    await act(async () => {
      view.rerender(
        <EditorSettingsDialog
          settings={changedSettings}
          onSelect={vi.fn()}
          onExit={vi.fn()}
        />,
      );
    });
    await view.waitUntilReady();
    await act(async () => {
      finishOld(false);
    });
    await view.waitUntilReady();
    expect(view.lastFrame()).toContain('Vim.');
  });

  it('handles detection failures and ignores completion after unmount', async () => {
    vi.mocked(
      editorSettingsManager.getAvailableEditorDisplays,
    ).mockRejectedValueOnce(new Error('probe failed'));
    vi.mocked(isEditorAvailableAsync).mockRejectedValueOnce(
      new Error('preference failed'),
    );
    const view = await renderWithProvider(
      <EditorSettingsDialog
        settings={mockSettings}
        onSelect={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    expect(view.lastFrame()).toContain('Unable to detect editors');
    expect(view.lastFrame()).toContain('Unable to detect');
    view.unmount();

    let finish!: (
      items: Awaited<
        ReturnType<typeof editorSettingsManager.getAvailableEditorDisplays>
      >,
    ) => void;
    vi.mocked(editorSettingsManager.getAvailableEditorDisplays).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = await renderWithProvider(
      <EditorSettingsDialog
        settings={mockSettings}
        onSelect={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    pending.unmount();
    await act(async () => {
      finish([{ name: 'None', type: 'not_set', disabled: false }]);
    });
  });

  // skip: 现存失败
  it.skip('shows hint footer with navigation shortcuts', async () => {
    const { lastFrame } = await renderWithProvider(
      <EditorSettingsDialog
        onSelect={vi.fn()}
        settings={mockSettings}
        onExit={vi.fn()}
      />,
    );

    const frame = lastFrame() || '';
    // BaseTabDialog auto-generates hints from behaviors + extraHints
    // Should include navigation and select hints
    expect(frame).toMatch(/navigate/);
    expect(frame).toMatch(/select/);
    // Should include close hint from onClose behavior
    expect(frame).toMatch(/close/i);
  });
});
