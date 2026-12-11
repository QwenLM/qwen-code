// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  clickButton,
  dirtyTreeError,
  flush,
  footerText,
  mount,
  mountWithBranches,
  workspaceGitPull,
} from '../test/branch-picker-fixture';

describe('BranchPickerPopover stash recovery', () => {
  it('keeps the recovery SHA alongside a successful retry until dismissed', async () => {
    const sha = 'dcda4a53ed6526ecc6c4cda837d665140a2baff1';
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: sha,
    });
    workspaceGitPull.mockResolvedValue({
      success: true,
      output: 'Already up to date.',
    });
    mountWithBranches();
    await flush();
    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain(sha.slice(0, 12));

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Already up to date.');
    expect(footerText()).toContain(sha.slice(0, 12));

    mount({ gitCwd: '/other-worktree' });
    await flush();
    expect(footerText()).not.toContain(sha.slice(0, 12));
    mount();
    await flush();
    clickButton('Dismiss');
    await flush();
    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Already up to date.');
    expect(footerText()).not.toContain(sha.slice(0, 12));
  });

  it('keeps the displaced stash recovery command across a successful retry and reopen', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output:
        'Updating 1..2\nrestored; stash entry aaaa was kept because the stash changed while dropping it, and the displaced entry bbbb could not be stored back — recover it with: git stash store bbbb',
      stashKept: true,
      stashSha: 'aaaa',
    });
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Already up to date.',
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    expect(footerText()).toContain('recover it with: git stash store bbbb');

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Already up to date.');
    expect(footerText()).toContain('recover it with: git stash store bbbb');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The notice is the only record of where the entries went; it must
    // survive the reopen reset like the conflict warning does.
    expect(footerText()).toContain('recover it with: git stash store bbbb');
  });
});
