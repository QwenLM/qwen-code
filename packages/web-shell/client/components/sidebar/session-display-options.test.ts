import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_FOLD_WORKING_STORAGE_KEY,
  readFoldWorkingSessions,
  restoreSessionDisplayDefaults,
  writeFoldWorkingSessions,
} from './session-display-options';
describe('session display options leaf', () => {
  it('restores the workspace, all-workspaces and capability-aware sort in one sequence', () => {
    const onViewChange = vi.fn();
    const onGroupChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onChange = vi.fn();
    const onDetailedChange = vi.fn();
    const onFoldWorkingChange = vi.fn();
    restoreSessionDisplayDefaults({
      onViewChange,
      onGroupChange,
      onWorkspaceChange,
      onChange,
      onDetailedChange,
      onFoldWorkingChange,
      recencyEnabled: true,
    });
    expect(onViewChange).toHaveBeenCalledWith('workspace');
    expect(onDetailedChange).toHaveBeenCalledWith(false);
    expect(onFoldWorkingChange).toHaveBeenCalledWith(false);
    expect(onGroupChange).toHaveBeenCalledWith('workspace');
    expect(onWorkspaceChange).toHaveBeenCalledWith('all');
    expect(onChange).toHaveBeenCalledWith('recencyAt');
    onChange.mockClear();
    restoreSessionDisplayDefaults({
      onGroupChange,
      onWorkspaceChange,
      onChange,
      onDetailedChange,
      recencyEnabled: false,
    });
    expect(onChange).toHaveBeenCalledWith('updatedAt');
  });

  it('defaults foldWorking to false and round-trips through localStorage when available', () => {
    const storage = new Map<string, string>();
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storage.set(key, value);
          },
        },
      },
    });
    try {
      expect(readFoldWorkingSessions()).toBe(false);
      writeFoldWorkingSessions(true);
      expect(storage.get(SESSION_FOLD_WORKING_STORAGE_KEY)).toBe('true');
      expect(readFoldWorkingSessions()).toBe(true);
      writeFoldWorkingSessions(false);
      expect(storage.get(SESSION_FOLD_WORKING_STORAGE_KEY)).toBe('false');
      expect(readFoldWorkingSessions()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: prevWindow,
      });
    }
  });
  it('keeps both menu components out of a helper import cycle', () => {
    const sheet = readFileSync(
      fileURLToPath(new URL('./SessionSortSheet.tsx', import.meta.url)),
      'utf8',
    );
    expect(sheet).not.toContain("from './SessionSortMenu'");
    expect(sheet).toContain("from './session-display-options'");
  });
});
