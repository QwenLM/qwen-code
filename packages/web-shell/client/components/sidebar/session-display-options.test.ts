import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { restoreSessionDisplayDefaults } from './session-display-options';

describe('session display options leaf', () => {
  it('restores the workspace, all-workspaces and capability-aware sort in one sequence', () => {
    const onGroupChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onChange = vi.fn();
    const onDetailedChange = vi.fn();
    restoreSessionDisplayDefaults({
      onGroupChange,
      onWorkspaceChange,
      onChange,
      onDetailedChange,
      recencyEnabled: true,
    });
    expect(onDetailedChange).toHaveBeenCalledWith(false);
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

  it('keeps both menu components out of a helper import cycle', () => {
    const sheet = readFileSync(
      fileURLToPath(new URL('./SessionSortSheet.tsx', import.meta.url)),
      'utf8',
    );
    expect(sheet).not.toContain("from './SessionSortMenu'");
    expect(sheet).toContain("from './session-display-options'");
  });
});
