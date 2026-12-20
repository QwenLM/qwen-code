/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  rememberSessionDisplayName,
} from '../session-catalog/session-catalog-store';
import {
  resolveAppSessionHeaderTitle,
  resolveChatHeaderTitle,
  resolveSessionDisplayName,
} from './session-header-title';

describe('resolveSessionDisplayName', () => {
  it('applies workspace/live priority and rejects mismatched session hints/summaries', () => {
    expect(
      resolveSessionDisplayName({
        sessionId: 's2',
        sessionContextKind: 'workspace',
        displayNameHint: 'Stale s1 hint',
        displayNameHintSessionId: 's1',
        summaryDisplayName: 'Stale s1 summary',
        summarySessionId: 's1',
        catalogDisplayName: 'Catalog s2',
      }),
    ).toBe('Catalog s2');

    expect(
      resolveSessionDisplayName({
        sessionId: 's2',
        sessionContextKind: 'workspace',
        displayNameHint: 'Hint s2',
        displayNameHintSessionId: 's2',
        summaryDisplayName: 'Summary s2',
        summarySessionId: 's2',
        catalogDisplayName: 'Catalog s2',
      }),
    ).toBe('Summary s2');

    expect(
      resolveSessionDisplayName({
        sessionId: 's2',
        sessionContextKind: 'workspace',
        connectionDisplayName: 'Authoritative s2',
        sessionStatusDisplayName: 'Status s2',
        displayNameHint: 'Hint s2',
        displayNameHintSessionId: 's2',
      }),
    ).toBe('Authoritative s2');
  });

  it('prefers sessionStatusDisplayName over connectionDisplayName for standalone sessions', () => {
    expect(
      resolveSessionDisplayName({
        sessionId: 'st-1',
        sessionContextKind: 'standalone',
        sessionStatusDisplayName: 'Renamed standalone',
        connectionDisplayName: 'Loaded standalone',
        standaloneSidebarTitle: 'Sidebar standalone',
      }),
    ).toBe('Renamed standalone');

    expect(
      resolveSessionDisplayName({
        sessionId: 'st-1',
        sessionContextKind: 'standalone',
        standaloneSidebarTitle: 'Sidebar standalone',
        displayNameHint: 'Hint standalone',
        displayNameHintSessionId: 'st-1',
      }),
    ).toBe('Sidebar standalone');
  });
});

describe('resolveChatHeaderTitle', () => {
  const labels = {
    newSessionLabel: 'New session',
    untitledSessionLabel: 'Untitled session',
  };

  it('returns loading instead of New session when switching/loading without a known title', () => {
    expect(
      resolveChatHeaderTitle({
        sessionDisplayName: undefined,
        isSwitchingOrLoading: true,
        hasMessages: false,
        ...labels,
      }),
    ).toEqual({ kind: 'loading' });
  });

  it('renders a known title immediately even while still loading', () => {
    expect(
      resolveChatHeaderTitle({
        sessionDisplayName: 'Investigate slow switch',
        isSwitchingOrLoading: true,
        hasMessages: false,
        ...labels,
      }),
    ).toEqual({ kind: 'title', text: 'Investigate slow switch' });
  });

  it('distinguishes empty new sessions from settled untitled history conversations', () => {
    expect(
      resolveChatHeaderTitle({
        sessionDisplayName: undefined,
        isSwitchingOrLoading: false,
        hasMessages: false,
        ...labels,
      }),
    ).toEqual({ kind: 'fallback', text: 'New session' });

    expect(
      resolveChatHeaderTitle({
        sessionDisplayName: undefined,
        isSwitchingOrLoading: false,
        hasMessages: true,
        ...labels,
      }),
    ).toEqual({ kind: 'fallback', text: 'Untitled session' });
  });
});

describe('resolveAppSessionHeaderTitle', () => {
  it('resolves workspace-less Live sessions from remembered title memory during slow load', () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(client, 'live-1', 'Live voice thread', '/live');

    const result = resolveAppSessionHeaderTitle({
      client,
      connection: {
        sessionId: 'live-1',
        workspaceCwd: undefined,
        sessionContext: { kind: 'live' },
        loadingTranscript: true,
        status: 'connecting',
      },
      sidebarSwitchingSessionId: 'live-1',
      hasMessages: false,
      newSessionLabel: 'New session',
      untitledSessionLabel: 'Untitled session',
    });

    expect(result.sessionDisplayName).toBe('Live voice thread');
    expect(result.chatHeaderTitle).toEqual({
      kind: 'title',
      text: 'Live voice thread',
    });
    getSessionCatalogStore(client).dispose();
  });

  it('keeps workspace isolation when workspaceCwd is provided', () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(client, 's1', 'Repo A task', '/repo-a');

    const crossWorkspace = resolveAppSessionHeaderTitle({
      client,
      connection: {
        sessionId: 's1',
        workspaceCwd: '/repo-b',
        sessionContext: { kind: 'workspace', cwd: '/repo-b' },
        loadingTranscript: true,
        status: 'connecting',
      },
      sidebarSwitchingSessionId: 's1',
      hasMessages: false,
      newSessionLabel: 'New session',
      untitledSessionLabel: 'Untitled session',
    });

    expect(crossWorkspace.sessionDisplayName).toBeUndefined();
    expect(crossWorkspace.chatHeaderTitle).toEqual({ kind: 'loading' });
    getSessionCatalogStore(client).dispose();
  });

  it('resolves standalone sessions restored via URL from remembered title memory', () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(client, 'st-url-1', 'Standalone URL chat');

    const result = resolveAppSessionHeaderTitle({
      client,
      connection: {
        sessionId: 'st-url-1',
        sessionContext: { kind: 'standalone' },
        loadingTranscript: true,
        status: 'connecting',
      },
      sidebarSwitchingSessionId: null,
      hasMessages: false,
      newSessionLabel: 'New session',
      untitledSessionLabel: 'Untitled session',
    });

    expect(result.sessionDisplayName).toBe('Standalone URL chat');
    expect(result.chatHeaderTitle).toEqual({
      kind: 'title',
      text: 'Standalone URL chat',
    });
    getSessionCatalogStore(client).dispose();
  });
});
