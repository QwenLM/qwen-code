// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { usePrimaryTreeEditingId } from './usePrimaryTreeEditingId';

const editingSession = (workspaceCwd?: string) =>
  ({
    sessionId: 'child',
    workspaceCwd,
  }) as DaemonSessionSummary;

const base = {
  liveView: false,
  selectedSessionSource: undefined,
  pinnedSessions: [],
  editingSessionIdentity: 'identity',
  pinnedExpanded: false,
  getIdentityForSession: () => 'identity',
  editingRecent: false,
};

describe('usePrimaryTreeEditingId', () => {
  it('matches cwd-less primary rows without wildcarding workspace sections', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        editingSession: editingSession(),
        primaryWorkspaceCwd: '',
      }),
    );
    expect(result.current.editingSessionIdForPrimaryTree).toBe('child');
    expect(result.current.editingSessionIdForSections).toBeUndefined();
    expect(
      result.current.editingSessionWorkspaceCwdForSections,
    ).toBeUndefined();
  });

  it('normalizes an empty editing cwd to the primary workspace', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        editingSession: editingSession(''),
        primaryWorkspaceCwd: '/tmp/project',
      }),
    );
    expect(result.current.editingSessionIdForPrimaryTree).toBe('child');
    expect(result.current.editingSessionIdForSections).toBe('child');
    expect(result.current.editingSessionWorkspaceCwdForSections).toBe(
      '/tmp/project',
    );
  });

  it('scopes a defined workspace cwd to that workspace only', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        editingSession: editingSession('/tmp/other'),
        primaryWorkspaceCwd: '/tmp/project',
      }),
    );
    expect(result.current.editingSessionIdForPrimaryTree).toBeUndefined();
    expect(result.current.editingSessionIdForSections).toBe('child');
    expect(result.current.editingSessionWorkspaceCwdForSections).toBe(
      '/tmp/other',
    );
  });

  it('matches the primary workspace cwd and passes it to sections', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        editingSession: editingSession('/tmp/project'),
        primaryWorkspaceCwd: '/tmp/project',
      }),
    );
    expect(result.current.editingSessionIdForPrimaryTree).toBe('child');
    expect(result.current.editingSessionIdForSections).toBe('child');
    expect(result.current.editingSessionWorkspaceCwdForSections).toBe(
      '/tmp/project',
    );
  });

  it('drops every pin when no session is being edited', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        editingSession: null,
        primaryWorkspaceCwd: '/tmp/project',
      }),
    );
    expect(result.current.editingSessionIdForPrimaryTree).toBeUndefined();
    expect(result.current.editingSessionIdForSections).toBeUndefined();
    expect(
      result.current.editingSessionWorkspaceCwdForSections,
    ).toBeUndefined();
  });

  it('drops every pin when the pinned section hosts the editor', () => {
    const { result } = renderHook(() =>
      usePrimaryTreeEditingId({
        ...base,
        pinnedExpanded: true,
        pinnedSessions: [editingSession('/tmp/project')],
        editingSession: editingSession('/tmp/project'),
        primaryWorkspaceCwd: '/tmp/project',
      }),
    );
    expect(result.current.pinnedSectionHostsEditing).toBe(true);
    expect(result.current.editingSessionIdForPrimaryTree).toBeUndefined();
    expect(result.current.editingSessionIdForSections).toBeUndefined();
    expect(
      result.current.editingSessionWorkspaceCwdForSections,
    ).toBeUndefined();
  });
});
