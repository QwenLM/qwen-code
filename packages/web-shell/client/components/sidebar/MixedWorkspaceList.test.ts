/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  mixedWorkspaceRows,
  mixedWorkspaceView,
  workspaceMoveActions,
} from './MixedWorkspaceList';

function local(cwd: string, displayName?: string): DaemonWorkspaceCapability {
  return {
    id: cwd,
    cwd,
    primary: false,
    trusted: true,
    ...(displayName ? { displayName } : {}),
  };
}

const names = (rows: ReturnType<typeof mixedWorkspaceRows>['rows']) =>
  rows.map((row) => ('cwd' in row ? row.cwd : `managed:${row.workspaceId}`));

describe('mixedWorkspaceRows', () => {
  const zulu = local('/tmp/zulu');
  const middle = local('/tmp/middle');
  const alpha = { workspaceId: 'ws-alpha', label: 'alpha' };

  it('falls back to the plain local order without managed rows', () => {
    const { rows, ordered } = mixedWorkspaceRows([zulu, middle], undefined, [
      middle.cwd,
    ]);
    expect(names(rows)).toEqual([middle.cwd, zulu.cwd]);
    expect(ordered).toEqual([middle, zulu]);
  });

  it('labels-sorts an empty managed source so loading cannot reorder rows', () => {
    // The caller passes [] while the managed catalog loads; the order must not
    // flip when the first managed workspace arrives.
    const { rows } = mixedWorkspaceRows([zulu, middle], [], []);
    expect(names(rows)).toEqual([middle.cwd, zulu.cwd]);
  });

  it('orders both sources by label when nothing was saved', () => {
    const { rows } = mixedWorkspaceRows([zulu, middle], [alpha], []);
    expect(names(rows)).toEqual([
      `managed:${alpha.workspaceId}`,
      middle.cwd,
      zulu.cwd,
    ]);
  });

  it('keeps managed rows in place when every local row is ranked', () => {
    // A full order is what one Move up/down or drag writes: every local cwd.
    const { rows, ordered } = mixedWorkspaceRows(
      [zulu, middle],
      [alpha],
      [zulu.cwd, middle.cwd],
    );
    expect(names(rows)).toEqual([
      `managed:${alpha.workspaceId}`,
      zulu.cwd,
      middle.cwd,
    ]);
    expect(ordered).toEqual([zulu, middle]);
  });

  it('never reports a managed workspace as part of the local order', () => {
    const { ordered } = mixedWorkspaceRows(
      [zulu, middle],
      [alpha],
      [alpha.workspaceId, zulu.cwd],
    );
    expect(
      ordered.every((row) => 'cwd' in row && row.cwd !== alpha.workspaceId),
    ).toBe(true);
    expect(ordered.map((row) => row.cwd)).toEqual([zulu.cwd, middle.cwd]);
  });
});

describe('mixedWorkspaceView', () => {
  const alpha = local('/tmp/alpha');
  const zulu = local('/tmp/zulu');
  const managed = { workspaceId: 'ws-m', label: 'mike' };

  it('hides managed rows under a local filter but keeps their label slots', () => {
    const all = mixedWorkspaceView([alpha, zulu], [managed], [], 'all');
    expect(names(all.visible)).toEqual([
      alpha.cwd,
      `managed:${managed.workspaceId}`,
      zulu.cwd,
    ]);
    const filtered = mixedWorkspaceView(
      [alpha, zulu],
      [managed],
      [],
      'workspace:/tmp/zulu',
    );
    // Only the caller narrows to one workspace; the view drops managed rows.
    expect(names(filtered.visible)).toEqual([alpha.cwd, zulu.cwd]);
    expect(filtered.ordered).toEqual([alpha, zulu]);
  });
});

describe('workspaceMoveActions', () => {
  it('offers both directions inside the local sequence', () => {
    const move = vi.fn();
    expect(Object.keys(workspaceMoveActions('/a', true, 1, 3, move))).toEqual([
      'moveUp',
      'moveDown',
    ]);
    workspaceMoveActions('/a', true, 1, 3, move).moveDown();
    expect(move).toHaveBeenCalledWith('/a', 1);
    workspaceMoveActions('/a', true, 1, 3, move).moveUp();
    expect(move).toHaveBeenCalledWith('/a', -1);
  });

  it('skips the ends and refuses when reordering is off', () => {
    const move = vi.fn();
    expect(workspaceMoveActions('/a', true, 0, 3, move)).toEqual({
      moveDown: expect.any(Function),
    });
    expect(workspaceMoveActions('/a', true, 2, 3, move)).toEqual({
      moveUp: expect.any(Function),
    });
    expect(workspaceMoveActions('/a', false, 1, 3, move)).toEqual({});
  });
});
