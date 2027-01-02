/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  mergeManagedGitCatalog,
  resolveManagedGitSession,
  sameRelativeCwd,
} from './managed-git-session';

it('rejects an unresolved detail even when the listed worktree matches and allows inspect', () => {
  const listed = {
    sessionId: 's1',
    updatedAt: 20,
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: {
      id: 'wt1',
      sessionId: 's1',
      workspaceId: 'ws',
      cwdRelative: '.',
      baseCommit: 'a'.repeat(40),
      revision: 1,
      state: 'ready',
      gitInspect: true,
    },
  } as unknown as ManagedAgentSessionSummary;
  const detailUnverified = {
    ...listed,
    worktree: { ...listed.worktree, gitInspect: undefined },
  } as ManagedAgentSessionSummary;
  expect(resolveManagedGitSession(detailUnverified, listed)).toBeUndefined();
  expect(resolveManagedGitSession(listed, listed)).toBe(listed);
});

function row(sessionId: string, updatedAt: number, gitInspect: boolean) {
  return {
    sessionId,
    updatedAt,
    worktree: { id: `wt-${sessionId}`, revision: updatedAt, gitInspect },
  } as unknown as ManagedAgentSessionSummary;
}

it('keeps newer list rows over stale pages and returns the same map when nothing changes', () => {
  const revoked = row('s1', 20, false);
  const initial = mergeManagedGitCatalog(new Map(), [revoked]);
  expect(mergeManagedGitCatalog(initial, [row('s1', 10, true)])).toBe(initial);
  expect(mergeManagedGitCatalog(initial, [revoked])).toBe(initial);
  expect(initial.get('s1')).toBe(revoked);

  const later = row('s1', 20, true);
  const replaced = mergeManagedGitCatalog(initial, [later]);
  expect(replaced).not.toBe(initial);
  expect(replaced.get('s1')).toBe(later);
  expect(initial.get('s1')).toBe(revoked);
});

function summaries() {
  const worktree = {
    id: 'wt1',
    sessionId: 's1',
    workspaceId: 'ws',
    cwdRelative: '.',
    baseCommit: 'a'.repeat(40),
    revision: 1,
    state: 'ready',
    gitInspect: true,
  };
  const target = {
    sessionId: 's1',
    updatedAt: 20,
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: { ...worktree },
  } as unknown as ManagedAgentSessionSummary;
  const listed = {
    ...target,
    worktree: { ...worktree },
  } as ManagedAgentSessionSummary;
  return { target, listed };
}

it('returns listed when both sides agree, target when listed is absent, and nothing when target is absent', () => {
  const { target, listed } = summaries();
  expect(resolveManagedGitSession(target, listed)).toBe(listed);
  expect(resolveManagedGitSession(target, undefined)).toBe(target);
  expect(resolveManagedGitSession(undefined, listed)).toBeUndefined();
});

it('intersects worktree grants independently of inspection and drops omitted grants', () => {
  const { target, listed } = summaries();
  target.worktree!.gitInspect = false;
  target.worktree!.gitOperations = ['preview', 'stage', 'commit'];
  listed.worktree!.gitOperations = ['preview', 'stage', 'unstage'];
  expect(
    resolveManagedGitSession(target, listed, true)?.worktree,
  ).toMatchObject({ gitInspect: false, gitOperations: ['preview', 'stage'] });
  delete listed.worktree!.gitOperations;
  expect(
    resolveManagedGitSession(target, listed)?.worktree?.gitOperations,
  ).toEqual([]);
});

it.each([false, true])(
  'intersects all three grants when confirming a branch (discovery %s)',
  (discovery) => {
    const { target, listed } = summaries();
    target.worktree!.branch = 'B';
    target.worktree!.gitOperations = ['preview', 'stage', 'commit'];
    listed.worktree!.branch = 'A';
    listed.worktree!.gitOperations = ['preview', 'stage', 'unstage'];
    const confirmed: ManagedAgentSessionSummary = {
      ...target,
      worktree: {
        ...target.worktree!,
        gitInspect: false,
        gitOperations: ['preview', 'commit', 'unstage'],
      },
    };
    expect(
      resolveManagedGitSession(target, listed, discovery, confirmed)?.worktree,
    ).toMatchObject({
      branch: 'B',
      gitInspect: false,
      gitOperations: ['preview'],
    });
    expect(listed.worktree!.branch).toBe('A');
  },
);

it('rejects unrelated or stale branch confirmations', () => {
  const { target, listed } = summaries();
  target.worktree!.branch = 'B';
  listed.worktree!.branch = 'A';
  for (const confirmed of [
    { ...target, updatedAt: 19 },
    { ...target, sessionId: 'other' },
    { ...target, worktree: { ...target.worktree!, revision: 2 } },
    { ...target, worktree: { ...target.worktree!, branch: 'C' } },
    { ...target, workspace: { ...target.workspace!, cwdRelative: 'other' } },
  ]) {
    expect(
      resolveManagedGitSession(target, listed, true, confirmed),
    ).toBeUndefined();
  }
});

const fieldMismatches: Array<[string, Record<string, unknown>]> = [
  ['id', { id: 'wt-other' }],
  ['sessionId', { sessionId: 's2' }],
  ['workspaceId', { workspaceId: 'ws-other' }],
  ['cwdRelative', { cwdRelative: 'sub' }],
  ['baseCommit', { baseCommit: 'b'.repeat(40) }],
  ['revision', { revision: 2 }],
  ['branch', { branch: 'other-branch' }],
  ['gitInspect false', { gitInspect: false }],
  ['gitInspect omitted', { gitInspect: undefined }],
  ['state blocked', { state: 'blocked' }],
];

it.each(fieldMismatches)(
  'rejects a listed row with mismatched %s',
  (_label, patch) => {
    const { target, listed } = summaries();
    const variant = {
      ...listed,
      worktree: { ...listed.worktree, ...patch },
    } as ManagedAgentSessionSummary;
    expect(resolveManagedGitSession(target, variant)).toBeUndefined();
  },
);

it.each(fieldMismatches)(
  'rejects a detail row with mismatched %s',
  (_label, patch) => {
    const { target, listed } = summaries();
    const variant = {
      ...target,
      worktree: { ...target.worktree, ...patch },
    } as ManagedAgentSessionSummary;
    expect(resolveManagedGitSession(variant, listed)).toBeUndefined();
  },
);

it.each([
  { workspaceId: 'ws-other' },
  { cwdRelative: 'sub' },
  { state: 'blocked' },
])('rejects a target whose workspace disagrees (%j)', (patch) => {
  const { target, listed } = summaries();
  const variant = {
    ...target,
    workspace: { ...target.workspace!, ...patch },
  } as ManagedAgentSessionSummary;
  expect(resolveManagedGitSession(variant, listed)).toBeUndefined();
});

it('compares cwd fields after relative path normalization and rejects invalid paths', () => {
  const { target, listed } = summaries();
  const raw = {
    ...target,
    workspace: { ...target.workspace!, cwdRelative: './sub//' },
    worktree: { ...target.worktree!, cwdRelative: './sub' },
  } as ManagedAgentSessionSummary;
  const rawListed = {
    ...listed,
    workspace: { ...listed.workspace!, cwdRelative: 'sub/.' },
    worktree: { ...listed.worktree!, cwdRelative: 'sub' },
  } as ManagedAgentSessionSummary;
  expect(resolveManagedGitSession(raw, rawListed, true)).toBe(rawListed);
  const invalid = {
    ...target,
    workspace: { ...target.workspace!, cwdRelative: '../outside' },
  } as ManagedAgentSessionSummary;
  expect(resolveManagedGitSession(invalid, listed, true)).toBeUndefined();
});

it('never treats identical invalid cwd strings as equal', () => {
  expect(sameRelativeCwd('/abs', '/abs')).toBe(false);
  expect(sameRelativeCwd('../x', '../x')).toBe(false);
  expect(sameRelativeCwd('./src//.', 'src')).toBe(true);
});
