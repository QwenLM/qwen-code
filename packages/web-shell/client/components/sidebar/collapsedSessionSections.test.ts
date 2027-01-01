// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
  EXPANDED_WORKING_SECTIONS_STORAGE_KEY,
  isSessionSectionExpanded,
  readWorkingSectionExpanded,
  readWorkspaceCollapsedGroupIds,
  replaceOwnedCollapsedSessionSectionIds,
  toggleSessionSectionId,
  writeWorkingSectionExpanded,
  writeWorkspaceCollapsedGroupIds,
} from './collapsedSessionSections';

afterEach(() => {
  window.localStorage.clear();
});

describe('collapsedSessionSections helpers', () => {
  it('merges owned ids without removing other owners', () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify([
        'group:primary',
        'recent',
        'ws:alpha|group:g1',
        'ws:beta|ungrouped',
      ]),
    );

    replaceOwnedCollapsedSessionSectionIds(
      new Set(['group:primary', 'color:red']),
      (id) => !id.startsWith('ws:'),
    );

    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual([
      'color:red',
      'group:primary',
      'ws:alpha|group:g1',
      'ws:beta|ungrouped',
    ]);
  });

  it('round-trips workspace-local group ids through namespaced storage', () => {
    writeWorkspaceCollapsedGroupIds('ws-1', new Set(['group-a', 'ungrouped']));
    writeWorkspaceCollapsedGroupIds('ws-2', new Set(['group-b']));

    expect(Array.from(readWorkspaceCollapsedGroupIds('ws-1')).sort()).toEqual([
      'group-a',
      'ungrouped',
    ]);
    expect(Array.from(readWorkspaceCollapsedGroupIds('ws-2')).sort()).toEqual([
      'group-b',
    ]);
    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual([
      'ws:ws-1|group:group-a',
      'ws:ws-1|ungrouped',
      'ws:ws-2|group:group-b',
    ]);
  });

  it('starts scheduled tasks collapsed and other sections expanded', () => {
    const task = 'scheduled-task:task-1';
    let ids = new Set<string>();
    expect(isSessionSectionExpanded(ids, task)).toBe(false);
    expect(isSessionSectionExpanded(ids, 'recent')).toBe(true);

    ids = toggleSessionSectionId(toggleSessionSectionId(ids, task), 'recent');
    writeWorkspaceCollapsedGroupIds('ws-1', ids);
    ids = readWorkspaceCollapsedGroupIds('ws-1');
    expect(isSessionSectionExpanded(ids, task)).toBe(true);
    expect(isSessionSectionExpanded(ids, 'recent')).toBe(false);

    ids = toggleSessionSectionId(toggleSessionSectionId(ids, task), 'recent');
    expect(ids).toEqual(new Set());
  });

  it('keeps a scheduled task collapsed by an earlier version collapsed', () => {
    const task = 'scheduled-task:task-1';
    const ids = new Set([task]);
    expect(isSessionSectionExpanded(ids, task)).toBe(false);
    expect(
      isSessionSectionExpanded(toggleSessionSectionId(ids, task), task),
    ).toBe(true);
  });

  it('defaults working folds to collapsed and persists per-scope expansion without clobbering siblings', () => {
    expect(readWorkingSectionExpanded('ws:alpha')).toBe(false);
    expect(readWorkingSectionExpanded('recent')).toBe(false);

    writeWorkingSectionExpanded('ws:alpha', true);
    writeWorkingSectionExpanded('recent', true);
    expect(readWorkingSectionExpanded('ws:alpha')).toBe(true);
    expect(readWorkingSectionExpanded('recent')).toBe(true);
    expect(readWorkingSectionExpanded('ws:beta')).toBe(false);

    writeWorkingSectionExpanded('ws:alpha', false);
    expect(readWorkingSectionExpanded('ws:alpha')).toBe(false);
    expect(readWorkingSectionExpanded('recent')).toBe(true);
    expect(
      JSON.parse(
        window.localStorage.getItem(EXPANDED_WORKING_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual(['recent']);
  });
});
