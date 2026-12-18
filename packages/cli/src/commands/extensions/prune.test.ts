/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import yargs from 'yargs';
import { handlePrune, pruneCommand } from './prune.js';

const mockPruneUnusedVersions = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    pruneUnusedVersions: mockPruneUnusedVersions,
  }),
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) =>
    params
      ? key.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match)
      : key,
}));

describe('extensions prune command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('parses the dry-run flag', async () => {
    mockPruneUnusedVersions.mockResolvedValue({
      pruned: [],
      removedWorkspaceRefs: 0,
    });
    const parser = yargs([]).command(pruneCommand).fail(false).locale('en');
    await parser.parseAsync('prune --dry-run');
    expect(mockPruneUnusedVersions).toHaveBeenCalledWith({
      dryRun: true,
    });
  });

  it('parses the missing-workspaces flag', async () => {
    mockPruneUnusedVersions.mockResolvedValue({
      pruned: [],
      removedWorkspaceRefs: 0,
    });
    const parser = yargs([]).command(pruneCommand).fail(false).locale('en');
    await parser.parseAsync('prune --missing-workspaces');
    expect(mockPruneUnusedVersions).toHaveBeenCalledWith({
      dryRun: false,
      pruneMissingWorkspaces: true,
    });
  });

  it('prints dry-run summary without mutating store', async () => {
    mockPruneUnusedVersions.mockResolvedValueOnce({
      pruned: [
        {
          id: 'a'.repeat(64),
          name: 'foo',
          versionSlot: '2.0.0',
          directory: '/tmp/.qwen/extension-versions/foo/2.0.0',
        },
      ],
      removedWorkspaceRefs: 1,
    });

    await handlePrune({ dryRun: true, missingWorkspaces: true });

    expect(mockPruneUnusedVersions).toHaveBeenCalledWith({
      dryRun: true,
      pruneMissingWorkspaces: true,
    });
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Would prune 1 stale workspace reference(s).',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Would prune foo (2.0.0) at /tmp/.qwen/extension-versions/foo/2.0.0',
    );
  });

  it('prints pruned summary for reclaimed refs and versions', async () => {
    mockPruneUnusedVersions.mockResolvedValueOnce({
      pruned: [
        {
          id: 'b'.repeat(64),
          name: 'bar',
          versionSlot: '3.0.0',
          directory: '/tmp/.qwen/extension-versions/bar/3.0.0',
        },
      ],
      removedWorkspaceRefs: 2,
    });

    await handlePrune({ missingWorkspaces: true });

    expect(mockPruneUnusedVersions).toHaveBeenCalledWith({
      dryRun: false,
      pruneMissingWorkspaces: true,
    });
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Pruned 2 stale workspace reference(s).',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Pruned bar (3.0.0) at /tmp/.qwen/extension-versions/bar/3.0.0',
    );
  });

  it('reports when nothing needs pruning', async () => {
    mockPruneUnusedVersions.mockResolvedValueOnce({
      pruned: [],
      removedWorkspaceRefs: 0,
    });

    await handlePrune();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'No unused extension versions to prune.',
    );
  });
});
