// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { I18nProvider } from '../../i18n';
import type { SessionCard } from '../overview/overview-model';
import type {
  EventInboxItem,
  EventInboxSideSessionHost,
} from './event-inbox-types';
import { indexInboxRelations } from './InboxRelations';

const mocks = vi.hoisted(() => ({
  innerConnection: {
    status: 'connected' as 'connected' | 'disconnected' | 'connecting',
    sessionId: 'sess-1' as string | undefined,
    sessionArchived: false,
    workspaceCwd: '/repo/alpha' as string | undefined,
  },
  providerProps: undefined as Record<string, unknown> | undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    status: 'connected',
    sessionId: 'outer-sess',
    workspaceCwd: '/repo/alpha',
    capabilities: {
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
      ],
    },
  }),
  useWorkspace: () => ({
    capabilities: {
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
      ],
    },
  }),
  useSession: () => ({ connection: mocks.innerConnection }),
  DaemonSessionProvider: ({
    children,
    ...props
  }: {
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    mocks.providerProps = props;
    return <div data-testid="mock-session-provider">{children}</div>;
  },
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({
    sessionId,
    title,
    embedded,
  }: {
    sessionId?: string;
    title?: string;
    embedded?: boolean;
  }) => (
    <div
      data-testid="mock-chat-pane"
      data-session-id={sessionId}
      data-embedded={String(Boolean(embedded))}
    >
      ChatPane: {title ?? sessionId}
    </div>
  ),
}));

import { EventInboxSidePane } from './EventInboxSidePane';

const card: SessionCard = {
  sessionId: 'sess-1',
  label: 'Alpha Session',
  status: 'idle',
  updatedAt: '2026-12-14T10:00:00.000Z',
  isCurrent: false,
  workspaceCwd: '/repo/alpha',
  hasActivePrompt: false,
  hasRunningBackgroundTasks: false,
  pendingPromptCount: 0,
  isLive: false,
  hasPrNeedsAction: false,
  hasPrMergedPendingCleanup: false,
};

const item: EventInboxItem = {
  id: 'evt-1',
  entityKey: 'alpha\0sess-1',
  kind: 'turn_completed',
  severity: 'p2',
  inInbox: true,
  ackable: true,
  fingerprint: 'fp',
  occurredAt: 1,
  isLiveEdge: false,
  occurrences: 1,
  card,
};

const relations = indexInboxRelations([card], new Set(['/repo/alpha']));

function pane(options?: {
  sideSessionHost?: EventInboxSideSessionHost;
  onLiveSessionChange?: ReturnType<typeof vi.fn>;
  onTerminalArchived?: ReturnType<typeof vi.fn>;
  cardOverride?: SessionCard;
  itemOverride?: EventInboxItem;
  language?: 'en' | 'zh-CN' | 'zh-TW' | 'ru' | 'ar';
}) {
  const activeCard = options?.cardOverride ?? card;
  const baseItem = options?.itemOverride ?? item;
  const activeItem: EventInboxItem = options?.itemOverride
    ? baseItem
    : activeCard === card
      ? baseItem
      : {
          ...baseItem,
          entityKey: `standalone\0${activeCard.sessionId}`,
          card: activeCard,
        };
  const activeRelations =
    activeCard === card
      ? relations
      : indexInboxRelations([activeCard], new Set([activeCard.workspaceCwd]));
  return (
    <I18nProvider language={options?.language ?? 'en'}>
      <EventInboxSidePane
        relations={activeRelations}
        onPrChange={vi.fn()}
        item={activeItem}
        isResolved={false}
        narrow={false}
        navigation={{ index: 0, total: 1 }}
        actionCapabilities={{
          cancel: false,
          release: false,
          archive: false,
          delete: false,
          restore: false,
        }}
        actionBusy={false}
        actionError={null}
        sideSessionHost={options?.sideSessionHost}
        onSelectEventId={vi.fn()}
        onDoneAndNext={vi.fn()}
        onAck={vi.fn()}
        onSessionMutation={vi.fn()}
        onOpenSessionFull={vi.fn()}
        onClose={vi.fn()}
        onLiveSessionChange={options?.onLiveSessionChange ?? vi.fn()}
        onTerminalArchived={options?.onTerminalArchived ?? vi.fn()}
      />
    </I18nProvider>
  );
}

describe('EventInboxSidePane embedded reporters and provider defaults', () => {
  beforeEach(() => {
    mocks.innerConnection = {
      status: 'connected',
      sessionId: 'sess-1',
      sessionArchived: false,
      workspaceCwd: '/repo/alpha',
    };
    mocks.providerProps = undefined;
  });

  afterEach(() => {
    cleanup();
  });

  it('applies embedded provider defaults and resolves the side host history page size', () => {
    const { rerender } = render(pane());
    expect(mocks.providerProps).toMatchObject({
      historyPageSize: WEB_SHELL_HISTORY_PAGE_SIZE,
      subagentTranscriptMode: 'summary',
      maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
      suppressOwnUserEcho: true,
      autoConnect: true,
    });

    rerender(
      pane({
        sideSessionHost: { historyPageSize: 120, restartSseOnPrompt: true },
      }),
    );
    expect(mocks.providerProps).toMatchObject({
      historyPageSize: 120,
      restartEventStreamOnPrompt: true,
      subagentTranscriptMode: 'summary',
      maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
      suppressOwnUserEcho: true,
      autoConnect: true,
    });
  });

  it('never reports archived for a non-archived item and reports a not-yet-connected mount once', () => {
    mocks.innerConnection = {
      status: 'disconnected',
      sessionId: undefined,
      sessionArchived: false,
      workspaceCwd: '/repo/alpha',
    };
    const onLiveSessionChange = vi.fn();
    const onTerminalArchived = vi.fn();
    const { rerender, unmount } = render(
      pane({ onLiveSessionChange, onTerminalArchived }),
    );

    expect(onTerminalArchived).not.toHaveBeenCalled();
    expect(onLiveSessionChange).toHaveBeenCalledTimes(1);
    expect(onLiveSessionChange).toHaveBeenCalledWith(null);

    mocks.innerConnection = {
      status: 'connected',
      sessionId: 'sess-1',
      sessionArchived: false,
      workspaceCwd: '/repo/alpha',
    };
    rerender(pane({ onLiveSessionChange, onTerminalArchived }));
    expect(onLiveSessionChange).toHaveBeenLastCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: '/repo/alpha',
      isStandalone: false,
    });
    expect(onTerminalArchived).not.toHaveBeenCalled();

    mocks.innerConnection = {
      status: 'disconnected',
      sessionId: undefined,
      sessionArchived: true,
      workspaceCwd: '/repo/alpha',
    };
    rerender(pane({ onLiveSessionChange, onTerminalArchived }));
    expect(onTerminalArchived).toHaveBeenCalledExactlyOnceWith('sess-1');
    expect(onLiveSessionChange).toHaveBeenLastCalledWith(null);

    unmount();
    expect(onTerminalArchived).toHaveBeenCalledTimes(1);
  });

  it('clears the live session report when a connected pane unmounts', () => {
    const onLiveSessionChange = vi.fn();
    const { unmount } = render(pane({ onLiveSessionChange }));
    expect(onLiveSessionChange).toHaveBeenLastCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: '/repo/alpha',
      isStandalone: false,
    });

    unmount();
    expect(onLiveSessionChange).toHaveBeenLastCalledWith(null);
    expect(onLiveSessionChange).toHaveBeenCalledTimes(2);
  });

  it('reports standalone cards as standalone live sessions without a workspace path', () => {
    const standaloneCard: SessionCard = {
      ...card,
      sourceType: 'standalone',
      workspaceCwd: '',
    };
    const onLiveSessionChange = vi.fn();
    render(pane({ cardOverride: standaloneCard, onLiveSessionChange }));
    expect(onLiveSessionChange).toHaveBeenLastCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: undefined,
      isStandalone: true,
    });
  });

  it('renders CI guard alert detail with http(s) links only and locale-specific copy', () => {
    const alertItem: EventInboxItem = {
      ...item,
      id: 'evt-ci',
      entityKey: 'ci:acme/alpha:main',
      kind: 'main_ci_guard',
      severity: 'p0',
      ciGuardAlert: {
        workspaceCwd: '/repo/alpha',
        repoLabel: 'acme/alpha',
        branch: 'main',
        sig12: 'deadbeef1234',
        reason: 'Unit tests failed on main',
        runUrl: 'https://github.com/acme/alpha/actions/runs/10',
        prNumber: 91,
        prUrl: 'javascript:alert(1)',
      },
    };
    const { getByTestId, rerender } = render(pane({ itemOverride: alertItem }));
    const detail = getByTestId('event-inbox-ci-guard-detail');
    expect(detail.textContent).toContain('acme/alpha@main');
    expect(detail.textContent).toContain('sig deadbeef1234');
    expect(detail.textContent).toContain('Unit tests failed on main');
    const hrefs = Array.from(detail.querySelectorAll('a')).map((anchor) =>
      anchor.getAttribute('href'),
    );
    expect(hrefs).toEqual(['https://github.com/acme/alpha/actions/runs/10']);

    rerender(pane({ itemOverride: alertItem, language: 'zh-CN' }));
    expect(getByTestId('event-inbox-ci-guard-detail').textContent).toContain(
      '主干 CI 守护',
    );
  });

  it('pins the session-id and archive clause guards of the shared presence hook', () => {
    const onLiveSessionChange = vi.fn();
    const onTerminalArchived = vi.fn();

    mocks.innerConnection = {
      status: 'connected',
      sessionId: 'other-sess',
      sessionArchived: false,
      workspaceCwd: '/repo/alpha',
    };
    const otherSession = render(
      pane({ onLiveSessionChange, onTerminalArchived }),
    );
    expect(onLiveSessionChange).toHaveBeenCalledTimes(1);
    expect(onLiveSessionChange).toHaveBeenLastCalledWith(null);
    otherSession.unmount();

    onLiveSessionChange.mockClear();
    onTerminalArchived.mockClear();
    mocks.innerConnection = {
      status: 'connected',
      sessionId: undefined,
      sessionArchived: true,
      workspaceCwd: '/repo/alpha',
    };
    const stillConnected = render(
      pane({ onLiveSessionChange, onTerminalArchived }),
    );
    expect(onTerminalArchived).not.toHaveBeenCalled();
    expect(onLiveSessionChange).toHaveBeenLastCalledWith(null);
    stillConnected.unmount();

    onTerminalArchived.mockClear();
    mocks.innerConnection = {
      status: 'disconnected',
      sessionId: 'sess-1',
      sessionArchived: true,
      workspaceCwd: '/repo/alpha',
    };
    const lingeringSessionId = render(
      pane({ onLiveSessionChange, onTerminalArchived }),
    );
    expect(onTerminalArchived).not.toHaveBeenCalled();
    expect(onLiveSessionChange).toHaveBeenLastCalledWith(null);
    lingeringSessionId.unmount();
  });
});
