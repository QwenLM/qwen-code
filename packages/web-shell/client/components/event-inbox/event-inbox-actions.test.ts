/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  deriveSessionCards,
  getSessionIdentity,
} from '../overview/overview-model';
import {
  isSessionCatalogArchived,
  isSessionCatalogDeleted,
} from '../../session-catalog/session-catalog-store';
import {
  evaluateEventInboxSessionActions,
  inboxBatches,
  mutateInboxSessions,
} from './event-inbox-actions';

const session: DaemonSessionSummary = {
  sessionId: 'one',
  workspaceCwd: '/a',
  clientCount: 1,
  updatedAt: '2026-12-14T10:00:00.000Z',
};
const features = [
  'session_archive',
  'session_archive_idle_guard',
  'session_delete_idle_guard',
  'session_worktree_restore_v1',
];
function caps(
  change: Partial<DaemonSessionSummary> = {},
  options: Partial<Parameters<typeof evaluateEventInboxSessionActions>[0]> = {},
) {
  const row = { ...session, ...change };
  const [card] = deriveSessionCards([row], undefined, []);
  return evaluateEventInboxSessionActions({
    card: card!,
    session: row,
    trusted: true,
    duplicate: false,
    features,
    ...options,
  });
}
const none = {
  cancel: false,
  release: false,
  archive: false,
  delete: false,
  restore: false,
};
describe('Event Inbox controls', () => {
  it('rejects missing, untrusted, voice, queued, background and uncertain work', () => {
    expect(caps({}, { session: undefined })).toEqual(none);
    expect(caps({ hasActivePrompt: true }, { trusted: false })).toEqual(none);
    expect(caps({ sourceType: 'qwen-live' })).toEqual(none);
    expect(caps({ pendingPromptCount: 2 })).toEqual(none);
    expect(caps({ hasRunningBackgroundTasks: true })).toEqual(none);
    expect(caps({ activeWorkState: 'unknown' })).toEqual(none);
    expect(caps({ hasTurnError: true, activeWorkState: 'active' })).toEqual(
      none,
    );
  });
  it('only stops cancellable work, refusing ambiguous controls and release of the current session', () => {
    expect(caps({ hasActivePrompt: true })).toEqual({ ...none, cancel: true });
    expect(caps({ isWaitingForPermission: true })).toEqual({
      ...none,
      cancel: true,
    });
    expect(caps({ hasActivePrompt: true }, { duplicate: true })).toEqual(none);
    expect(caps({}, { duplicate: true })).toEqual({
      ...none,
      archive: true,
      delete: true,
    });
    expect(
      caps({}, { card: deriveSessionCards([session], 'one', [])[0]! }),
    ).toEqual({ ...none, archive: true, delete: true });
    expect(caps({}, { features: ['session_archive'] })).toEqual({
      ...none,
      release: true,
    });
  });
  it('allows restore and archive but not delete on a removed worktree', () => {
    const worktree = {
      path: '/a/b',
      slug: 'b',
      branch: '',
      worktreeRemoved: { archiveKey: 'snap' },
      canRestore: true,
    };
    expect(caps({ worktree })).toMatchObject({
      restore: true,
      archive: true,
      delete: false,
    });
    expect(caps({ worktree: { ...worktree, canRestore: false } }).restore).toBe(
      false,
    );
    expect(
      caps({ worktree: { path: '/a/b', slug: 'b', branch: 'b' } }).delete,
    ).toBe(false);
  });
  it('chunks per owner and isolates equal IDs across primary, secondary and standalone', async () => {
    const [first] = deriveSessionCards([session], undefined, []);
    const secondary = { ...first!, workspaceCwd: '/b' };
    const standalone = {
      ...first!,
      workspaceCwd: '',
      sourceType: 'standalone' as const,
    };
    const cards = [first!, secondary, standalone];
    expect(
      inboxBatches(
        [
          ...cards,
          ...Array.from({ length: 100 }, (_, i) => ({
            ...first!,
            sessionId: String(i),
          })),
        ],
        'archive',
      ).map((group) => group.length),
    ).toEqual([100, 1, 1, 1]);
    const ok = {
      archived: ['one'],
      alreadyArchived: [],
      errors: [],
      notFound: [],
    };
    const archiveSessionsData = vi.fn().mockResolvedValue(ok);
    const archiveStandaloneSessions = vi.fn().mockResolvedValue(ok);
    const other = vi.fn().mockResolvedValue({
      ...ok,
      archived: [],
      errors: [{ sessionId: 'one', error: 'busy' }],
    });
    const workspaceByCwd = vi.fn(() => ({ archiveSessionsData: other }));
    const client = {
      archiveSessionsData,
      archiveStandaloneSessions,
      deleteStandaloneSessions: vi.fn().mockResolvedValue({
        removed: ['one'],
        notFound: [],
        errors: [],
      }),
      workspaceByCwd,
    } as unknown as DaemonClient;
    const results = await Promise.all(
      inboxBatches(cards, 'archive').map((group) =>
        mutateInboxSessions(client, '/a', group, 'archive', 'missing'),
      ),
    );
    expect(results).toEqual([
      new Map(),
      new Map([[getSessionIdentity(secondary), 'busy']]),
      new Map(),
    ]);
    expect(workspaceByCwd).toHaveBeenCalledWith('/b');
    expect(archiveSessionsData).toHaveBeenCalledWith(['one'], {
      requireIdle: true,
    });
    expect(other).toHaveBeenCalledWith(['one'], { requireIdle: true });
    expect(archiveStandaloneSessions).toHaveBeenCalledWith(['one']);
    expect(isSessionCatalogArchived(client, 'one')).toBe(true);
    expect(isSessionCatalogArchived(client, 'one', '/a')).toBe(true);
    expect(isSessionCatalogArchived(client, 'one', '/b')).toBe(false);

    await mutateInboxSessions(client, '/a', [standalone], 'delete', 'missing');
    expect(isSessionCatalogDeleted(client, 'one')).toBe(true);
    expect(isSessionCatalogDeleted(client, 'one', '/a')).toBe(false);
  });

  it('routes cwd-less legacy cards and deletion invalidation to the primary workspace', async () => {
    const [card] = deriveSessionCards([session], undefined, []);
    const legacy = {
      ...card!,
      workspaceCwd: undefined as unknown as string,
    };
    const deleteSessionsData = vi.fn().mockResolvedValue({
      removed: ['one'],
      notFound: [],
      errors: [],
    });
    const invalidate = vi.fn();
    const captureDeletion = vi.fn(() => invalidate);
    const workspaceByCwd = vi.fn();
    const client = {
      deleteSessionsData,
      workspaceByCwd,
    } as unknown as DaemonClient;

    const results = await mutateInboxSessions(
      client,
      '/a',
      [legacy],
      'delete',
      'missing',
      captureDeletion,
    );

    expect(results).toEqual(new Map());
    expect(workspaceByCwd).not.toHaveBeenCalled();
    expect(deleteSessionsData).toHaveBeenCalledWith(['one'], {
      requireIdle: true,
    });
    expect(captureDeletion).toHaveBeenCalledWith('/a');
    expect(invalidate).toHaveBeenCalledWith(['one']);
    expect(isSessionCatalogDeleted(client, 'one', '/a')).toBe(true);
    expect(isSessionCatalogDeleted(client, 'one')).toBe(false);
  });

  it('does not mark any scope for a legacy card with no known owner', async () => {
    const [card] = deriveSessionCards([session], undefined, []);
    const legacy = { ...card!, workspaceCwd: '' };
    const client = {
      archiveSessionsData: async () => ({
        archived: ['one'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      }),
      deleteSessionsData: async () => ({
        removed: ['one'],
        notFound: [],
        errors: [],
      }),
    } as unknown as DaemonClient;
    const done = vi.fn();
    for (const action of ['archive', 'delete'] as const) {
      await mutateInboxSessions(
        client,
        undefined,
        [legacy],
        action,
        'missing',
        undefined,
        done,
      );
    }
    expect(done.mock.calls).toEqual([[['one']], [['one']]]);
    expect(isSessionCatalogArchived(client, 'one')).toBe(false);
    expect(isSessionCatalogDeleted(client, 'one', '/unrelated')).toBe(false);
    expect(isSessionCatalogDeleted(client, 'one')).toBe(false);
  });

  it('marks completed archive and delete mutations in their owning scope', async () => {
    const rows = [
      { ...session, sessionId: 'arch-a', workspaceCwd: '/a' },
      { ...session, sessionId: 'arch-b', workspaceCwd: '/b' },
      { ...session, sessionId: 'del-a', workspaceCwd: '/a' },
    ];
    const cards = deriveSessionCards(rows, undefined, []);
    const cardA = cards.find((card) => card.sessionId === 'arch-a')!;
    const cardDelete = cards.find((card) => card.sessionId === 'del-a')!;
    const archiveSessionsData = vi.fn().mockResolvedValue({
      archived: ['arch-a'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const deleteSessionsData = vi.fn().mockResolvedValue({
      removed: ['del-a'],
      notFound: [],
      errors: [],
    });
    const client = {
      workspaceByCwd: () => ({ archiveSessionsData, deleteSessionsData }),
    } as unknown as DaemonClient;

    await mutateInboxSessions(client, '/b', [cardA], 'archive', 'missing');
    await mutateInboxSessions(client, '/b', [cardDelete], 'delete', 'missing');

    expect(archiveSessionsData).toHaveBeenCalledWith(['arch-a'], {
      requireIdle: true,
    });
    expect(isSessionCatalogArchived(client, 'arch-a', '/a')).toBe(true);
    expect(isSessionCatalogArchived(client, 'arch-a', '/b')).toBe(false);
    expect(isSessionCatalogArchived(client, 'arch-a')).toBe(false);
    expect(isSessionCatalogDeleted(client, 'del-a', '/a')).toBe(true);
    expect(isSessionCatalogDeleted(client, 'del-a', '/b')).toBe(false);
    expect(isSessionCatalogDeleted(client, 'del-a')).toBe(false);
  });
});
