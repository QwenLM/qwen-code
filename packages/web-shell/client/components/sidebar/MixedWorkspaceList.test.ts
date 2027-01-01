/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { ManagedSidebarWorkspaceOption } from '../managed/managed-sidebar-bridge';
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

describe('unified mixed workspace ordering and reconciliation', () => {
  const zuluLocal = local('/tmp/zulu');
  const middleLocal = local('/tmp/middle');
  const alphaManaged: ManagedSidebarWorkspaceOption = {
    workspaceId: 'm-alpha',
    label: 'alpha',
  };
  const betaManaged: ManagedSidebarWorkspaceOption = {
    workspaceId: 'm-beta',
    label: 'beta',
  };

  it('allows free cross-type interleaving when explicit mixed keys are present', () => {
    const { rows, ordered } = mixedWorkspaceRows(
      [zuluLocal, middleLocal],
      [alphaManaged, betaManaged],
      [zuluLocal.cwd, middleLocal.cwd],
      [betaManaged.workspaceId, alphaManaged.workspaceId],
      ['managed', 'local', 'managed', 'local'],
    );
    expect(names(rows)).toEqual([
      'managed:m-beta',
      '/tmp/zulu',
      'managed:m-alpha',
      '/tmp/middle',
    ]);
    expect(ordered).toEqual([zuluLocal, middleLocal]);
  });

  it('applies authoritative managed server order even before any browser mixed order exists', () => {
    const { rows } = mixedWorkspaceRows(
      [zuluLocal, middleLocal],
      [alphaManaged, betaManaged],
      [zuluLocal.cwd, middleLocal.cwd],
      [betaManaged.workspaceId, alphaManaged.workspaceId],
    );
    expect(names(rows)).toEqual([
      'managed:m-beta',
      'managed:m-alpha',
      '/tmp/zulu',
      '/tmp/middle',
    ]);
  });

  it('honors empty ranks and skips surplus slots while appending new rows', () => {
    const { rows } = mixedWorkspaceRows(
      [zuluLocal, middleLocal],
      [betaManaged, alphaManaged],
      [],
      [],
      ['local', 'managed', 'managed', 'managed'],
    );
    expect(names(rows)).toEqual([
      '/tmp/middle',
      'managed:m-alpha',
      'managed:m-beta',
      '/tmp/zulu',
    ]);
  });

  it('appends new rows at their label slots instead of counting label hits', () => {
    // The saved slots placed delta, alpha and zulu; charlie and beta arrived
    // later, so they keep the label positions between the placed rows.
    const delta = local('/tmp/delta');
    const alpha = local('/tmp/alpha');
    const charlie = local('/tmp/charlie');
    const zulu: ManagedSidebarWorkspaceOption = {
      workspaceId: 'ws-zulu',
      label: 'zulu',
    };
    const beta: ManagedSidebarWorkspaceOption = {
      workspaceId: 'ws-beta',
      label: 'beta',
    };
    const { rows } = mixedWorkspaceRows(
      [charlie, alpha, delta],
      [beta, zulu],
      [delta.cwd, alpha.cwd],
      [zulu.workspaceId, beta.workspaceId],
      ['local', 'local', 'managed'],
    );
    expect(names(rows)).toEqual([
      '/tmp/delta',
      '/tmp/alpha',
      'managed:ws-zulu',
      'managed:ws-beta',
      '/tmp/charlie',
    ]);
  });
});
