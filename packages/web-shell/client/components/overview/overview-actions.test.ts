/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  executeSessionControlBatch,
  formatControlBatchError,
  type OverviewControlTarget,
} from './overview-actions';
import {
  deriveSessionCards,
  getSessionIdentity,
  type SessionCard,
} from './overview-model';

function cardFor(
  sessionId: string,
  workspaceCwd: string,
  extra: {
    displayName?: string;
    sourceType?: string;
    hasActivePrompt?: boolean;
    clientCount?: number;
  } = {},
): SessionCard {
  return deriveSessionCards(
    [
      {
        sessionId,
        workspaceCwd,
        updatedAt: '2026-12-14T10:00:00Z',
        ...extra,
      },
    ],
    undefined,
  )[0]!;
}

describe('overview-actions executeSessionControlBatch', () => {
  it('routes current cancel via cancelCurrentSession, others via cancelSession, and separates workspace vs standalone refreshes', async () => {
    const currentCard = cardFor('s-cur', '/ws-primary', {
      displayName: 'Current',
      hasActivePrompt: true,
    });
    const otherWsCard = cardFor('s-other', '/ws-secondary', {
      displayName: 'Secondary',
      hasActivePrompt: true,
    });
    const standaloneCard = cardFor('s-sa', '/internal/conversations', {
      displayName: 'Standalone',
      sourceType: 'standalone',
      hasActivePrompt: true,
    });

    const cancelCurrentSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => {});
    const onRefreshWorkspace = vi.fn();
    const onRefreshStandalone = vi.fn();

    const targets: OverviewControlTarget[] = [
      {
        card: currentCard,
        isCurrent: true,
        isStandalone: false,
        ownerCwd: '/ws-primary',
      },
      {
        card: otherWsCard,
        isCurrent: false,
        isStandalone: false,
        ownerCwd: '/ws-secondary',
      },
      {
        card: standaloneCard,
        isCurrent: false,
        isStandalone: true,
        ownerCwd: undefined,
      },
    ];

    const result = await executeSessionControlBatch(targets, 'cancel', {
      currentClientId: 'client-1',
      cancelCurrentSession,
      cancelSession,
      onRefreshWorkspace,
      onRefreshStandalone,
    });

    expect(cancelCurrentSession).toHaveBeenCalledTimes(1);
    expect(cancelSession).toHaveBeenCalledTimes(2);
    expect(cancelSession).toHaveBeenCalledWith('s-other', undefined);
    expect(cancelSession).toHaveBeenCalledWith('s-sa', undefined);
    expect(result.succeededIdentities).toEqual(
      new Set([
        getSessionIdentity(currentCard),
        getSessionIdentity(otherWsCard),
        getSessionIdentity(standaloneCard),
      ]),
    );
    expect(result.failures).toEqual([]);
    expect(onRefreshWorkspace).toHaveBeenCalledWith('/ws-primary');
    expect(onRefreshWorkspace).toHaveBeenCalledWith('/ws-secondary');
    expect(onRefreshWorkspace).not.toHaveBeenCalledWith(
      '/internal/conversations',
    );
    expect(onRefreshStandalone).toHaveBeenCalledTimes(1);
  });

  it('settles all targets on partial failure during batch release and formats localized summaries', async () => {
    const okPrimary = cardFor('s-ok', '/ws-a', {
      displayName: 'Alpha',
      clientCount: 1,
    });
    const failSecondary = cardFor('s-fail', '/ws-b', {
      displayName: 'Beta',
      clientCount: 1,
    });
    const okStandalone = cardFor('s-sa', '/internal/sa', {
      displayName: 'Solo',
      sourceType: 'standalone',
      clientCount: 1,
    });

    const releaseSession = vi.fn(async (id: string) => {
      if (id === 's-fail') {
        throw new Error('409 ambiguous_session_owner');
      }
    });
    const onRefreshWorkspace = vi.fn();
    const onRefreshStandalone = vi.fn();

    const result = await executeSessionControlBatch(
      [
        {
          card: okPrimary,
          isCurrent: false,
          isStandalone: false,
          ownerCwd: '/ws-a',
        },
        {
          card: failSecondary,
          isCurrent: false,
          isStandalone: false,
          ownerCwd: '/ws-b',
        },
        {
          card: okStandalone,
          isCurrent: false,
          isStandalone: true,
        },
      ],
      'release',
      {
        releaseSession,
        onRefreshWorkspace,
        onRefreshStandalone,
      },
    );

    expect(result.attempted).toBe(3);
    expect(result.succeededIdentities).toEqual(
      new Set([
        getSessionIdentity(okPrimary),
        getSessionIdentity(okStandalone),
      ]),
    );
    expect(result.failures).toEqual([
      {
        identity: getSessionIdentity(failSecondary),
        sessionId: 's-fail',
        label: 'Beta',
        error: '409 ambiguous_session_owner',
      },
    ]);
    expect(onRefreshWorkspace).toHaveBeenCalledTimes(2);
    expect(onRefreshStandalone).toHaveBeenCalledTimes(1);

    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(formatControlBatchError(result, en)).toBe(
      'Released 2 of 3 sessions; 1 failed (Beta: 409 ambiguous_session_owner)',
    );
    expect(formatControlBatchError(result, zh)).toBe(
      '已释放 2/3 个会话，1 个失败（Beta: 409 ambiguous_session_owner）',
    );
  });

  it('formats single-item failures and truncates detail lists beyond three failures', async () => {
    const en = getTranslator('en');
    const single = await executeSessionControlBatch(
      [
        {
          card: cardFor('s1', '/ws', { displayName: 'One' }),
          isCurrent: false,
          isStandalone: false,
          ownerCwd: '/ws',
        },
      ],
      'cancel',
      {
        cancelSession: vi.fn(async () => {
          throw new Error('Session not live');
        }),
      },
    );
    expect(formatControlBatchError(single, en)).toBe(
      'Failed to stop turn: Session not live',
    );

    const fourTargets = ['A', 'B', 'C', 'D'].map((name) => ({
      card: cardFor(`s-${name}`, '/ws', { displayName: name }),
      isCurrent: false,
      isStandalone: false,
      ownerCwd: '/ws',
    }));
    const allFailed = await executeSessionControlBatch(fourTargets, 'cancel', {
      cancelSession: vi.fn(async () => {
        throw new Error('timeout');
      }),
    });
    expect(formatControlBatchError(allFailed, en)).toBe(
      'Failed to stop 4 sessions (A: timeout; B: timeout; C: timeout; +1)',
    );
  });
});
